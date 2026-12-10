import type { ChatMessage } from './domain.ts'

export const agentStates = ['pending', 'running', 'completed', 'failed', 'stopped', 'unknown'] as const
export type AgentState = typeof agentStates[number]
export interface AgentActivity {
  id: string
  status: AgentState
  label?: string
  task?: string
  model?: string
  summary?: string
}
export const agentActive = (status: AgentState) => status === 'pending' || status === 'running'

export interface AgentEvent {
  kind: string
  id?: string
  name?: string
  input?: Record<string, unknown>
  tool_use_id?: string
  is_error?: boolean
  content?: string
  agent_id?: string
  status?: AgentState
  label?: string
  task?: string
  model?: string
  summary?: string
  requires_agent_tool?: boolean
}

const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 12000) : undefined

/** Public LingNet projection from collaboration items and Claude Agent/Task
 * tool receipts. Source status stays unknown when the run has no final event. */
export class AgentLedger {
  private rows = new Map<string, AgentActivity>()
  private tools = new Map<string, boolean>()
  hasTool(id: string) { return this.tools.has(id) }
  ingest(item: AgentEvent, claude: boolean) {
    if (claude && item.kind === 'tool' && item.id && (item.name === 'Agent' || item.name === 'Task') && item.input &&
      (typeof item.input.prompt === 'string' || typeof item.input.subagent_type === 'string')) {
      const previous = this.rows.get(item.id)
      this.tools.set(item.id, item.input.run_in_background === true)
      this.rows.set(item.id, { ...previous, id: item.id, status: previous?.status ?? 'running',
        label: text(item.input.description) ?? previous?.label, task: text(item.input.prompt) ?? previous?.task,
        model: text(item.input.model) ?? previous?.model })
    } else if (claude && item.kind === 'tool_result') {
      const id = item.tool_use_id ?? item.id
      const previous = id ? this.rows.get(id) : undefined
      if (!id || !previous || !this.tools.has(id) || !agentActive(previous.status)) return
      if (item.is_error) this.rows.set(id, { ...previous, status: 'failed', summary: text(item.content) })
      else if (!this.tools.get(id) && !/<status>\s*async_launched\s*<\/status>/i.test(item.content ?? '')) {
        this.rows.set(id, { ...previous, status: 'completed' })
      }
    } else if (item.kind === 'subagent' && item.agent_id && (!item.requires_agent_tool || this.tools.has(item.agent_id))) {
      const id = item.agent_id
      const previous = this.rows.get(id)
      this.rows.set(id, { id, status: item.status && agentStates.includes(item.status) ? item.status : previous?.status ?? 'unknown',
        label: text(item.label) ?? previous?.label, task: text(item.task) ?? previous?.task,
        model: text(item.model) ?? previous?.model, summary: text(item.summary) ?? previous?.summary })
    }
  }
  read(active: boolean): AgentActivity[] {
    return [...this.rows.values()].reverse().map(row => !active && agentActive(row.status)
      ? { ...row, status: 'unknown' as const } : row).sort((a, b) => Number(agentActive(b.status)) - Number(agentActive(a.status)))
  }
}

function agentToolId(id: string) {
  if (!id.startsWith('[')) return id
  try {
    const key: unknown = JSON.parse(id)
    return Array.isArray(key) && key.length === 2 && typeof key[1] === 'string' ? key[1] : id
  } catch { return id }
}

/** A migrated Claude tool call can still identify the agent even when its separate status events were not stored. */
export function claudeAgentEvidence(messages: readonly ChatMessage[]) {
  const ledger = new AgentLedger()
  for (const message of messages) for (const tool of message.activity ?? []) {
    if ((tool.name !== 'Agent' && tool.name !== 'Task') || !tool.input || tool.input.length > Array.from(tool.input.text).length) continue
    let input: unknown
    try { input = JSON.parse(tool.input.text) } catch { continue }
    if (!input || typeof input !== 'object' || Array.isArray(input)) continue
    const id = agentToolId(tool.id)
    ledger.ingest({ kind: 'tool', id, name: tool.name, input: input as Record<string, unknown> }, true)
    if (tool.status === 'completed' || tool.status === 'failed' || tool.status === 'denied') {
      ledger.ingest({ kind: 'tool_result', tool_use_id: id, content: tool.output?.text, is_error: tool.status !== 'completed' }, true)
    }
  }
  return ledger.read(false)
}

export function mergeAgentEvidence(rows: readonly AgentActivity[], evidence: readonly AgentActivity[]) {
  const missing = new Map(evidence.map(row => [row.id, row]))
  const result = rows.map(row => {
    const recorded = missing.get(row.id)
    if (!recorded) return row
    missing.delete(row.id)
    return { ...row, label: row.label || recorded.label, task: row.task || recorded.task,
      model: row.model || recorded.model, summary: row.summary || (row.status === recorded.status ? recorded.summary : undefined) }
  })
  return [...result, ...missing.values()]
}
