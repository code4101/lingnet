import { catalogObject as object, withJsonLineProcess } from './catalog-process.ts'
import type { RunInput, SteerResult, SteerTurn } from './harness.ts'
import type { ContextUsage, ToolApproval, TurnQuestion } from '../src/domain.ts'
import { codexGoalControl } from './codex-goal.ts'
import { ServiceError } from './service-error.ts'
import { catalogContextWindow, requestContextUsage, tokenCount } from './request-usage.ts'

type Json = Record<string, unknown>
type RpcId = string | number
const string = (value: unknown) => typeof value === 'string' ? value : ''
const rpcId = (value: unknown): value is RpcId => typeof value === 'string' || typeof value === 'number'
const types: Record<string, string> = { commandExecution: 'command_execution', fileChange: 'file_change',
  agentMessage: 'agent_message', plan: 'agent_message', mcpToolCall: 'mcp_tool_call', webSearch: 'web_search',
  collabAgentToolCall: 'collab_tool_call', collabToolCall: 'collab_tool_call' }

export function codexApprovalRequest(method: string, params: Json, item: Json): Omit<ToolApproval, 'id'> | undefined {
  const file = method === 'item/fileChange/requestApproval'
  if (!file && method !== 'item/commandExecution/requestApproval') return
  if (params.networkApprovalContext || params.additionalPermissions) return
  if (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes('accept')) return
  const command = string(params.command ?? item.command)
  const cwd = string(params.cwd ?? item.cwd)
  if (file ? !Array.isArray(item.changes) || !item.changes.length || !!params.grantRoot : !command || !cwd) return
  const input = JSON.stringify(file ? { changes: item.changes, reason: params.reason } :
    { command, cwd, actions: params.commandActions, reason: params.reason }, null, 2)
  if (input.length > 16_000) return
  return { tool: file ? '文件修改' : '命令执行', input }
}

export function codexQuestions(value: unknown): TurnQuestion[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 12) return
  const questions: TurnQuestion[] = []
  const ids = new Set<string>()
  for (const raw of value) {
    const row = object(raw)
    const { id, question, header } = row
    if (typeof id !== 'string' || !/^[\w.-]{1,128}$/.test(id) || ids.has(id) ||
      typeof question !== 'string' || !question.trim() || question.length > 4000 ||
      typeof header !== 'string' || header.length > 200) return
    const options = []
    const labels = new Set<string>()
    const choices = row.options ?? []
    if (!Array.isArray(choices) || choices.length > 16) return
    for (const rawOption of choices) {
      const { label, description } = object(rawOption)
      if (typeof label !== 'string' || !label.trim() || label.length > 400 || labels.has(label) ||
        typeof description !== 'string' || description.length > 1600) return
      labels.add(label)
      options.push({ label, description })
    }
    ids.add(id)
    questions.push({ id, header, question, options, isOther: row.isOther === true, isSecret: row.isSecret === true })
  }
  if (JSON.stringify(questions).length > 32_000) return
  return questions
}

export async function runCodexAppServer(executable: string, cwd: string, env: NodeJS.ProcessEnv, input: RunInput,
  model: string | undefined, sandbox: 'read-only' | 'workspace-write' | 'danger-full-access', config: string[], prompt: Json[],
  feed: (event: Json) => void, prepareSteer?: (...args: [...Parameters<SteerTurn>, (prompt: Json[]) => Promise<SteerResult>]) => Promise<SteerResult>,
  modelProvider?: string) {
  const idle = new AbortController()
  const signal = AbortSignal.any([input.signal, idle.signal])
  const pending = new Map<RpcId, AbortController>()
  const goalRequests = new Map<number, (value?: Json) => void>()
  let steering: { id: number; done: Promise<SteerResult>; resolve: (result: SteerResult) => void } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const heartbeat = () => {
    clearTimeout(timer)
    if (input.idleTimeoutMs && !pending.size && !signal.aborted) {
      timer = setTimeout(() => idle.abort(new Error('harness 无输出超时')), input.idleTimeoutMs)
    }
  }
  const cancel = (id: RpcId) => {
    pending.get(id)?.abort()
    pending.delete(id)
    heartbeat()
  }
  try {
    heartbeat()
    await withJsonLineProcess(executable, cwd, env, [...config, 'app-server', '--listen', 'stdio://'], signal, async (write, read, pid) => {
      if (pid) input.pidReady?.(pid)
      let sequence = 0
      let threadId = ''
      let turnId = ''
      let startingTurn = false
      let ended = false
      let usage: Json = {}
      let outputBase = input.nativeId ? input.priorUsage?.output : 0
      let context: ContextUsage | undefined
      const items = new Map<string, Json>()
      const streamed = new Set<string>()
      const requests = new Set<RpcId>()
      let hasText = false

      function waitForReply(id: RpcId, reply: (signal: AbortSignal) => Promise<Json>, fallback: Json) {
        const stop = new AbortController()
        pending.set(id, stop)
        heartbeat()
        void reply(stop.signal).catch(() => fallback).then(result => {
          if (pending.get(id) !== stop || signal.aborted) return
          write({ id, result })
          cancel(id)
        })
      }

      function authorize(id: RpcId, method: string, params: Json) {
        if (requests.has(id)) return
        requests.add(id)
        const active = !ended && !!turnId && params.threadId === threadId && params.turnId === turnId
        if (method === 'item/tool/requestUserInput') {
          const questions = active ? codexQuestions(params.questions) : undefined
          const ask = input.ask
          const empty = { answers: {} }
          if (!questions || !ask || pending.size >= 8) { write({ id, result: empty }); return }
          waitForReply(id, async signal => {
            const ms = params.autoResolutionMs
            const deadline = typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647
              ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : signal
            const answers = await ask({ questions }, deadline)
            return { answers: Object.fromEntries(Object.entries(answers ?? {}).map(([key, value]) => [key, { answers: [value] }])) }
          }, empty)
          return
        }
        const request = active ? codexApprovalRequest(method, params, items.get(string(params.itemId)) ?? {}) : undefined
        if (!request || !input.approve || pending.size >= 8) {
          if (method === 'item/fileChange/requestApproval' || method === 'item/commandExecution/requestApproval') {
            write({ id, result: { decision: 'decline' } })
          } else write({ id, error: { code: -32601, message: 'Unsupported request' } })
          return
        }
        const approve = input.approve
        waitForReply(id, async signal => ({ decision: await approve(request, signal) ? 'accept' : 'decline' }), { decision: 'decline' })
      }

      function event(message: Json) {
        const method = string(message.method)
        const params = object(message.params)
        if (!method && typeof message.id === 'number' && goalRequests.has(message.id)) {
          goalRequests.get(message.id)?.(message)
          return
        }
        if (!method && steering && steering.id === message.id) {
          const response = object(message.result)
          const error = object(message.error)
          steering?.resolve(response.turnId === turnId ? 'accepted'
            : error.code === -32601 || error.code === -32602 ? 'rejected' : 'unknown')
          return
        }
        if (method && rpcId(message.id)) return authorize(message.id, method, params)
        if (!threadId || params.threadId !== threadId) return
        const turn = object(params.turn)
        if (startingTurn && method === 'turn/started' && !turnId) turnId = string(turn.id)
        if (method === 'serverRequest/resolved' && rpcId(params.requestId)) cancel(params.requestId)
        if (!turnId || (params.turnId ?? turn.id) !== turnId) return
        if (method === 'turn/started') feed({ type: 'turn.started' })
        if (method === 'thread/tokenUsage/updated') {
          const reported = object(params.tokenUsage)
          const total = object(reported.total)
          if (Object.keys(total).length) usage = total
          const last = object(reported.last)
          const output = tokenCount(total.outputTokens)
          if (output !== undefined) {
            // An imported thread can have no saved usage baseline. Its last request still belongs to this turn.
            if (outputBase === undefined || output < outputBase) outputBase = Math.max(0, output - (tokenCount(last.outputTokens) ?? 0))
            input.outputTokens?.(output - outputBase)
          }
          context = requestContextUsage(last.inputTokens, last.outputTokens,
            reported.modelContextWindow ?? params.modelContextWindow ?? catalogContextWindow(model))
          input.contextUsage?.(context)
        }
        if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof params.delta === 'string') {
          input.outputThinking?.(params.delta)
        }
        if ((method === 'item/agentMessage/delta' || method === 'item/plan/delta') && typeof params.delta === 'string') {
          const id = string(params.itemId)
          input.delta((hasText && !streamed.has(id) ? '\n\n' : '') + params.delta)
          streamed.add(id)
          hasText = true
        }
        if (method === 'item/started' || method === 'item/completed') {
          const item = object(params.item)
          const id = string(item.id)
          if (method === 'item/started' && id) {
            items.set(id, item)
            if (items.size > 64) items.delete(items.keys().next().value!)
          } else items.delete(id)
          if (method === 'item/completed' && (item.type === 'agentMessage' || item.type === 'plan') && !streamed.has(id) && typeof item.text === 'string') {
            input.delta((hasText ? '\n\n' : '') + item.text)
            hasText = true
          }
          feed({ type: method.replace('/', '.'), item: { ...item, type: types[string(item.type)] ?? item.type,
            exit_code: item.exitCode, agents_states: item.agentsStates, sender_thread_id: item.senderThreadId,
            receiver_thread_ids: item.receiverThreadIds } })
        }
        if (method === 'turn/completed') {
          ended = true
          feed(turn.status === 'completed' ? { type: 'turn.completed', usage: {
            input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cached_input_tokens: usage.cachedInputTokens,
          }, context } : { type: 'turn.failed', error: turn.error })
        }
      }

      async function next() { const message = await read(); heartbeat(); return message }
      async function call(method: string, params: Json) {
        const id = ++sequence
        write({ id, method, params })
        for (;;) {
          const message = await next()
          if (message.id !== id || message.method) { event(message); continue }
          if (message.error) throw new Error(string(object(message.error).message) || 'Codex App Server 请求失败')
          return object(message.result)
        }
      }

      await call('initialize', { clientInfo: { name: 'lingnet', version: '2' }, capabilities: { experimentalApi: true } })
      write({ method: 'initialized' })
      const approvalPolicy = input.approve ? 'on-request' : 'never'
      const opened = await call(input.nativeId ? 'thread/resume' : 'thread/start', {
        cwd, model, modelProvider, sandbox, approvalPolicy, developerInstructions: input.developerInstructions,
        ...(input.nativeId ? { threadId: input.nativeId, excludeTurns: true } : {}),
      })
      threadId = string(object(opened.thread).id)
      if (!/^[a-z0-9][\w-]{1,99}$/i.test(threadId) || (input.nativeId && threadId !== input.nativeId)) {
        throw new Error('Codex App Server 返回了无效的原生线程')
      }
      const desired = sandbox === 'danger-full-access' ? 'dangerFullAccess' : sandbox === 'workspace-write' ? 'workspaceWrite' : 'readOnly'
      const policy = object(opened.sandbox)
      const outsideRoots = Array.isArray(policy.writableRoots) && policy.writableRoots.some(root => root !== cwd)
      if (opened.approvalPolicy !== approvalPolicy || policy.type !== desired || (desired !== 'dangerFullAccess' && (policy.networkAccess === true || outsideRoots)) ||
        (desired === 'workspaceWrite' && (policy.excludeTmpdirEnvVar !== true || policy.excludeSlashTmp !== true))) {
        throw new Error('workspace permission: Codex App Server 未确认所选审批和沙箱')
      }
      feed({ type: 'thread.started', thread_id: threadId })
      const activeModel = model ?? string(opened.model)
      if (input.codexPlan && !activeModel) throw new Error('workspace permission: Codex 未返回计划模式可用模型')
      const collaborationMode = activeModel ? { mode: input.codexPlan ? 'plan' : 'default',
        settings: { model: activeModel, reasoning_effort: input.effort, developer_instructions: input.developerInstructions ?? null } } : undefined
      startingTurn = true
      const result = await call('turn/start', { threadId, input: prompt, model, effort: input.effort, collaborationMode })
      const confirmed = string(object(result.turn).id)
      if (!confirmed || (turnId && turnId !== confirmed)) throw new Error('Codex App Server 返回了无效的运行轮次')
      turnId = confirmed
      startingTurn = false
      feed({ type: 'turn.started' })
      const sendSteer = (prompt: Json[]): Promise<SteerResult> => {
        if (ended || signal.aborted || steering) return Promise.resolve('rejected')
        const id = ++sequence
        let reply!: (result: SteerResult) => void
        const done = new Promise<SteerResult>(resolve => { reply = resolve })
        const timeout = setTimeout(() => steering?.resolve('unknown'), 10_000)
        steering = { id, done, resolve(result) {
          clearTimeout(timeout)
          steering = undefined
          reply(result)
        } }
        try { write({ id, method: 'turn/steer', params: { threadId, expectedTurnId: turnId, input: prompt } }) }
        catch { steering?.resolve('unknown') }
        return done
      }
      if (prepareSteer) input.steerReady?.((text, files) => prepareSteer(text, files, sendSteer))
      input.goalReady?.(codexGoalControl((method, params) => new Promise<Json>((resolve, reject) => {
        if (ended || signal.aborted || goalRequests.size >= 8) {
          reject(new ServiceError(409, 'Codex 目标正在结算，请重试'))
          return
        }
        const id = ++sequence
        const expire = setTimeout(() => goalRequests.get(id)?.(), 10_000)
        goalRequests.set(id, response => {
          clearTimeout(expire)
          goalRequests.delete(id)
          if (!response) reject(new ServiceError(409, '未确认目标操作，请重新读取状态'))
          else if (response.error) reject(new ServiceError(502, 'Codex 目标接口暂不可用'))
          else resolve(object(response.result))
        })
        try { write({ id, method, params }) }
        catch { goalRequests.get(id)?.() }
      }), threadId))
      while (!ended) event(await next())
      input.steerReady?.()
      input.goalReady?.()
      while (steering) {
        const message = await Promise.race([next().catch(() => 'unknown' as const), steering.done])
        if (message === 'unknown') steering?.resolve('unknown')
        if (typeof message !== 'string') event(message)
      }
    })
  } finally {
    input.steerReady?.()
    input.goalReady?.()
    for (const finish of goalRequests.values()) finish()
    steering?.resolve('unknown')
    for (const stop of pending.values()) stop.abort()
    pending.clear()
    clearTimeout(timer)
  }
}
