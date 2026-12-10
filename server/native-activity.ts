import type { ToolActivity } from '../src/domain.ts'
import { AgentLedger, type AgentActivity, type AgentState } from '../src/agents.ts'
import { contextToolInput } from '../src/context-evidence.ts'

const codexNames = new Map([
  ['command_execution', '命令执行'], ['file_change', '文件修改'],
  ['mcp_tool_call', 'MCP 工具'], ['web_search', '网页搜索'], ['collab_tool_call', '子代理调用'],
])
const maximumActivities = 24
const maximumRows = 60
const fieldLimit = 1500
const outputLimit = 4000
const collabNames = new Map([
  ['spawn_agent', '启动子代理'], ['send_input', '向子代理发消息'], ['wait', '等待子代理'], ['close_agent', '关闭子代理'],
])
const agentState = new Map<string, AgentState>([
  ['pending_init', 'pending'], ['running', 'running'], ['completed', 'completed'],
  ['errored', 'failed'], ['interrupted', 'stopped'], ['shutdown', 'stopped'], ['not_found', 'unknown'],
])
const claudeTaskStates = new Map<string, AgentState>([
  ['pending', 'pending'], ['running', 'running'], ['completed', 'completed'], ['failed', 'failed'],
  ['stopped', 'stopped'], ['killed', 'stopped'], ['cancelled', 'stopped'],
])
const claudeTaskEvents = new Set(['task_started', 'task_progress', 'task_notification', 'task_updated'])
const agentText = (value: unknown) => typeof value === 'string' && value.trim() ? value.slice(0, 2048) : undefined
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
const toolName = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,80}$/.test(value)

const points = (text: string) => Array.from(text).length
const clip = (text: string, limit: number) => points(text) > limit ? Array.from(text).slice(0, limit).join('') + '…' : text

/** Keep every call's parameters readable as valid JSON, shortening only oversized string fields. */
function toolInput(tool: string, input: unknown): ToolActivity['input'] {
  const reference = contextToolInput(tool, input)
  if (!input || typeof input !== 'object' || Array.isArray(input)) return reference
  const full = JSON.stringify(input, null, 2)
  if (!full || full === '{}') return reference
  const bounded = Object.fromEntries(Object.entries(input).map(([key, value]) =>
    [key, typeof value === 'string' ? clip(value, fieldLimit) : value]))
  const text = JSON.stringify(bounded, null, 2)
  return { text: clip(text, fieldLimit * 4), length: points(full) }
}

function isContextReference(tool: string, input: ToolActivity['input']) {
  if (!input) return false
  try { return !!contextToolInput(tool, JSON.parse(input.text)) } catch { return false }
}

function toolOutput(content: unknown): ToolActivity['output'] {
  const text = Array.isArray(content)
    ? content.flatMap(item => item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n')
    : typeof content === 'string' ? content : ''
  return { text: clip(text, outputLimit), length: points(text) }
}

export class NativeActivity {
  private rows = new Map<string, ToolActivity>()
  private readonly contextRows = new Map<string, ToolActivity>()
  private readonly publish: (rows: ToolActivity[]) => void
  private readonly agents?: (rows: AgentActivity[]) => void
  private readonly claudeAgents = new AgentLedger()
  private readonly claudeTaskTools = new Map<string, string>()
  private claudeSession?: string
  constructor(publish: (rows: ToolActivity[]) => void, agents?: (rows: AgentActivity[]) => void) {
    this.publish = publish; this.agents = agents
  }

  codex(event: any) {
    if (!['item.started', 'item.updated', 'item.completed'].includes(event.type)) return
    const item = event.item
    const custom = item?.type === 'custom_tool_call'
    const name = custom ? (toolName(item.name) ? item.name : '工具调用') : codexNames.get(item?.type)
    if (!name) return
    const mcp = item.type === 'mcp_tool_call'
    const tool = mcp && toolName(item.server) && toolName(item.tool) ? `mcp__${item.server}__${item.tool}` : name
    const input = mcp ? toolInput(tool, item.arguments)
      : item.type === 'command_execution' && typeof item.command === 'string' ? toolInput(name, { command: item.command })
      : item.type === 'file_change' && Array.isArray(item.changes) ? toolInput(name, { changes: item.changes })
      : custom && typeof item.input === 'string' ? toolInput(name, { input: item.input }) : undefined
    const output = item.type === 'command_execution' && event.type === 'item.completed' && typeof item.aggregated_output === 'string'
      ? toolOutput(item.aggregated_output) : undefined
    const failed = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0) ||
      (mcp && (!!item.error || item.result?.isError === true))
    const status = item.status === 'declined' ? 'denied' : failed ? 'failed' : event.type === 'item.completed' ? 'completed' : 'running'
    const label = item.type === 'collab_tool_call' ? collabNames.get(item.tool) ?? name : input ? tool : name
    this.update(item.id, label, status, input, output)
    if (item.type === 'collab_tool_call') this.codexAgents(item)
  }

  private codexAgents(item: any) {
    if (!this.agents) return
    const states = item.agents_states && typeof item.agents_states === 'object' ? item.agents_states : {}
    const ids = new Set([...Object.keys(states), ...(Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [])])
    const rows: AgentActivity[] = []
    for (const id of [...ids].slice(0, maximumActivities)) {
      if (!validId(id) || id === item.sender_thread_id) continue
      const state = agentState.get(states[id]?.status)
      const spawned = item.tool === 'spawn_agent' && item.status === 'completed'
      if (!state && !spawned) continue
      const row: AgentActivity = { id, status: state ?? 'pending' }
      const task = spawned ? agentText(item.prompt) : undefined
      const model = spawned ? agentText(item.model) : undefined
      const summary = agentText(states[id]?.message)
      if (task) row.task = task
      if (model) row.model = model
      if (summary) row.summary = summary
      rows.push(row)
    }
    if (rows.length) this.agents(rows)
  }

  claude(event: any) {
    if (event.type === 'system' && event.subtype === 'init' && validId(event.session_id)) this.claudeSession = event.session_id
    const main = !event.parent_tool_use_id && (!this.claudeSession || !event.session_id || event.session_id === this.claudeSession)
    if (main && event.type === 'system' && claudeTaskEvents.has(event.subtype)) this.claudeTask(event)
    const label = (value: unknown) => toolName(value) ? value : '工具调用'
    const stream = event.type === 'stream_event' && event.event?.type === 'content_block_start' ? event.event.content_block : undefined
    if (stream?.type === 'tool_use') {
      const name = label(stream.name)
      this.update(stream.id, name, 'running', toolInput(name, stream.input))
    }
    for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
      if (event.type === 'assistant' && block?.type === 'tool_use') {
        const name = label(block.name)
        this.update(block.id, name, 'running', toolInput(name, block.input))
        if (main && validId(block.id) && (block.name === 'Agent' || block.name === 'Task')) {
          this.claudeAgents.ingest({ kind: 'tool', id: block.id, name: block.name, input: block.input }, true)
          this.publishClaudeAgents()
        }
      }
      if (event.type === 'user' && block?.type === 'tool_result') {
        const existing = this.rows.get(block.tool_use_id) ?? this.contextRows.get(block.tool_use_id)
        if (existing) this.update(existing.id, existing.name, block.is_error ? 'failed' : 'completed', undefined, toolOutput(block.content))
        if (main && validId(block.tool_use_id) && this.claudeAgents.hasTool(block.tool_use_id)) {
          const rawContent: unknown = block.content
          const content = Array.isArray(rawContent)
            ? rawContent.flatMap(item => item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n')
            : rawContent
          this.claudeAgents.ingest({ kind: 'tool_result', tool_use_id: block.tool_use_id,
            content: agentText(content), is_error: block.is_error === true }, true)
          this.publishClaudeAgents()
        }
      }
    }
    if (event.type === 'result' && Array.isArray(event.permission_denials)) {
      for (const denial of event.permission_denials) {
        const name = label(denial?.tool_name)
        this.update(denial?.tool_use_id, name, 'denied', toolInput(name, denial?.tool_input))
      }
    }
  }

  private claudeTask(event: any) {
    const { subtype, task_id: id, tool_use_id: tool } = event
    if (!validId(id)) return
    if (subtype === 'task_started' && (event.task_type === 'local_agent' || event.task_type === 'remote_agent')) {
      this.claudeTaskTools.set(id, validId(tool) ? tool : id)
    }
    const agent = this.claudeTaskTools.get(id)
    if (!agent) return
    const status = claudeTaskStates.get(event.patch?.status || event.status) ??
      (subtype === 'task_started' || subtype === 'task_progress' ? 'running' : undefined)
    this.claudeAgents.ingest({ kind: 'subagent', agent_id: agent, status,
      task: subtype === 'task_started' ? agentText(event.description) : undefined,
      summary: agentText(event.summary) ?? (subtype === 'task_progress' ? agentText(event.description) : undefined) }, true)
    this.publishClaudeAgents()
  }

  private publishClaudeAgents() {
    if (!this.agents) return
    const rows = this.claudeAgents.read(true)
    if (rows.length) this.agents(rows.slice(0, maximumActivities))
  }

  private update(id: unknown, name: string, status: ToolActivity['status'], input?: ToolActivity['input'], output?: ToolActivity['output']) {
    if (typeof id !== 'string' || !id || id.length > 128) return
    const recent = this.rows.get(id)
    const previous = recent ?? this.contextRows.get(id)
    if (previous?.status === 'denied' || (previous && status === 'running' && previous.status !== 'running')) {
      if (!input) return
      status = previous.status
    }
    if (!input && previous?.input) { input = previous.input; name = previous.name }
    output ??= previous?.output
    if (previous?.name === name && previous.status === status && previous.input?.text === input?.text &&
      previous.output?.text === output?.text) return
    const row = { id, name, status, ...(input ? { input } : {}), ...(output ? { output } : {}) }
    if (recent || !previous) {
      this.rows.set(id, row)
      if (this.rows.size > maximumRows) this.rows.delete(this.rows.keys().next().value!)
    }
    if (isContextReference(name, input)) this.contextRows.set(id, row)
    // Context references retain their receipts even after ordinary tools scroll out of the recent activity window.
    this.publish([...this.contextRows.values()].filter(item => !this.rows.has(item.id)).concat([...this.rows.values()]))
  }
}
