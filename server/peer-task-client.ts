import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { callPeer, inspectPeer, peerEndpoint, PeerTransportError } from './peer-client.ts'
import { peerNodeId } from './peer-identity.ts'
import type { PeerTaskStatus } from '../src/peer-directory.ts'

const requestTypes = ['ask', 'diagnose', 'delegate', 'repair']
const responseLimit = 8 * 1024 * 1024

export function peerTaskStatus(value: unknown): value is PeerTaskStatus {
  return value === 'pending' || value === 'running' || value === 'completed' || value === 'failed'
}

function record(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>
}

function id(value: unknown, label: string) {
  if (typeof value !== 'string' || !peerNodeId.test(value)) throw new Error(`${label}无效`)
  return value
}

function optionalText(value: unknown, max: number, label: string) {
  if (value === undefined) return
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label}无效`)
  return value.trim()
}

function turn(input: unknown, expected?: string, session?: string): Record<string, unknown> & { id: string; session_id: string; status: PeerTaskStatus } {
  const row = record(input)
  const turnId = id(row?.id, '对端轮次编号')
  const sessionId = id(row?.session_id, '对端会话编号')
  const status = row?.status
  if (!peerTaskStatus(status) ||
    (expected && turnId !== expected) || (session && sessionId !== session)) throw new Error('对端轮次与请求不符')
  return { ...row, id: turnId, session_id: sessionId, status }
}

function session(input: unknown, expected?: string): Record<string, unknown> & { id: string } {
  const row = record(input)
  const sessionId = id(row?.id, '对端会话编号')
  if (expected && sessionId !== expected) throw new Error('对端会话与请求不符')
  return { ...row, id: sessionId }
}

const transient = (error: unknown) => error instanceof PeerTransportError && (error.status === undefined || [502, 503, 504].includes(error.status))

export async function connectPeerTasks(address: string, token: string, expectedId: string) {
  id(expectedId, '预期节点编号')
  const peer = await inspectPeer(address, token, expectedId)
  const canSubmit = peer.capabilities.includes('turns')
  if (!canSubmit && !peer.capabilities.includes('turn_history')) throw new Error('对端未声明节点任务能力')
  const endpoint = peerEndpoint(address)
  const call = (url: URL, payload?: object, timeout = 10_000) => callPeer(url, token, payload, undefined, Math.ceil(timeout), responseLimit)

  async function retry(url: URL, payload?: object, deadline = performance.now() + 30_000) {
    for (let backoff = 1000; ; backoff = Math.min(backoff * 2, 8000)) {
      try { return await call(url, payload, Math.min(10_000, Math.max(1, deadline - performance.now()))) }
      catch (error) {
        if (!transient(error) || deadline - performance.now() <= backoff) throw error
        await delay(backoff)
      }
    }
  }

  return {
    async submit(requestId: string, input: unknown, sender: { id: string; name?: string; kind?: 'device' | 'user' }, sessionId?: string) {
      if (!canSubmit) throw new Error('对端节点仅开放任务历史读取')
      id(requestId, '固定请求编号')
      id(sender.id, '发送节点编号')
      if (sessionId !== undefined) id(sessionId, '对端会话编号')
      if (peer.status === 'disabled') throw new Error('对端已关闭任务接待')
      const data = record(input)
      const instruction = data?.instruction
      if (typeof instruction !== 'string' || !instruction.trim() || Buffer.byteLength(instruction) > 80_000) {
        throw new Error('任务正文必填且最多 80000 字节')
      }
      const requestType = data?.request_type ?? 'ask'
      if (typeof requestType !== 'string' || !requestTypes.includes(requestType)) throw new Error('任务类型无效')
      const title = optionalText(data?.title, 120, '会话标题')
      const localRef = optionalText(data?.local_session, 120, '本机会话编号')
      const runtime = data?.runtime === undefined ? undefined : id(data.runtime, '运行器')
      const model = optionalText(data?.model, 160, '模型')
      if ((runtime || model) && !peer.capabilities.includes('runtime_selection')) throw new Error('对端不支持逐条指定运行器或模型')
      const steer = data?.steer
      if (steer !== undefined && typeof steer !== 'boolean') throw new Error('引导选项无效')
      if (steer && (!sessionId || !peer.capabilities.includes('steer'))) throw new Error('引导要求已有会话且对端支持')
      const context = record(data?.context)
      if (data?.context !== undefined && !context) throw new Error('上下文需要 JSON 对象')
      const payload = {
        requester: { kind: sender.kind ?? 'device', id: sender.id, display_name: optionalText(sender.name || undefined, 120, '节点名称') ?? sender.id,
          session: localRef ?? '' },
        request_type: requestType, instruction, title, runtime, model, steer,
        context: { ...context, request_id: requestId, _lingnet: { trace_id: requestId, origin: sender.id, hops: 1 } },
      }
      if (Buffer.byteLength(JSON.stringify(payload)) > 100_000) throw new Error('节点任务正文和上下文超出容量上限')
      const url = new URL(sessionId ? `sessions/${sessionId}/turns` : 'sessions', endpoint)
      const response = await retry(url, payload).catch(error => {
        if (transient(error)) throw new Error('对端提交结果待确认，请保留同一请求编号重试', { cause: error })
        throw error
      })
      const result = sessionId ? turn(response, undefined, sessionId) : turn(
        Array.isArray(response.turns) ? response.turns[0] : undefined, undefined, session(response).id)
      const receipt = record(result.context)
      const requester = record(result.requester)
      if (receipt?.request_id !== requestId) throw new Error('对端未确认固定请求编号')
      const merged = steer === true && typeof receipt.merged_into === 'string' && peerNodeId.test(receipt.merged_into)
      if (result.instruction !== instruction || result.request_type !== requestType || requester?.id !== sender.id ||
        (requester.session ?? '') !== (localRef ?? '') || (!sessionId && title && response.title !== title) ||
        (!merged && ((runtime && result.runtime !== runtime) || (model && result.model !== model)))) {
        throw new Error('固定请求编号已关联另一条任务')
      }
      return result
    },
    async list(limit = 30) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('节点会话数量须为 1 至 200')
      const url = new URL('sessions', endpoint)
      url.searchParams.set('limit', String(limit))
      const { items } = await retry(url)
      if (!Array.isArray(items)) throw new Error('对端节点会话列表格式无效')
      return items.map(item => session(item))
    },
    async session(sessionId: string) {
      id(sessionId, '对端会话编号')
      const response = await retry(new URL(`sessions/${sessionId}`, endpoint))
      if (!Array.isArray(response.turns)) throw new Error('对端节点会话未返回轮次')
      return { ...session(response, sessionId), turns: response.turns.map(item => turn(item, undefined, sessionId)) }
    },
    async status(turnId: string, waitSeconds = 0) {
      id(turnId, '对端轮次编号')
      if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 3600) throw new Error('等待时间须为 0 至 3600 秒')
      const url = new URL(`turns/${turnId}`, endpoint)
      const deadline = performance.now() + waitSeconds * 1000
      let result = turn(await retry(url, undefined, waitSeconds ? deadline : undefined), turnId)
      if (!canSubmit || result.archive_needs_review === true) return result
      let backoff = 1000
      while ((result.status === 'pending' || result.status === 'running') && performance.now() < deadline) {
        const started = performance.now()
        const remaining = deadline - started
        if (peer.capabilities.includes('long_poll') && remaining >= 1000) {
          url.searchParams.set('wait', String(Math.min(40, Math.floor(remaining / 1000))))
        } else url.searchParams.delete('wait')
        try {
          result = turn(await call(url, undefined, Math.max(1, Math.min(45_000, remaining))), turnId, result.session_id)
          backoff = 1000
        } catch (error) {
          if (!transient(error)) throw error
          backoff = Math.min(backoff * 2, 8000)
        }
        if (result.status !== 'pending' && result.status !== 'running') break
        const pause = Math.min(deadline - performance.now(), started + backoff - performance.now())
        if (pause > 0) await delay(pause)
      }
      return result
    },
    async cancel(turnId: string) {
      id(turnId, '对端轮次编号')
      if (!canSubmit || !peer.capabilities.includes('cancel')) throw new Error('对端不支持取消轮次')
      return turn(await call(new URL(`turns/${turnId}/cancel`, endpoint), {}), turnId)
    },
  }
}
