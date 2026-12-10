import { AgentLedger, type AgentEvent } from '../src/agents.ts'

const agentId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 12_000) : undefined

/** History pages arrive newest first, while tool receipts and task updates must be applied in source order. */
export class LegacyAgentEvidence {
  private readonly pages: AgentEvent[][] = []
  private readonly claude: boolean
  bytes = 0

  constructor(claude: boolean) { this.claude = claude }

  addPage(items: readonly AgentEvent[]) {
    const events: AgentEvent[] = []
    for (const item of items) {
      const event = this.project(item)
      if (!event) continue
      this.bytes += Buffer.byteLength(JSON.stringify(event))
      events.push(event)
    }
    if (events.length) this.pages.push(events)
  }

  read() {
    const ledger = new AgentLedger()
    const observed = new Set<string>()
    for (const events of this.pages.toReversed()) for (const event of events) {
      if (event.kind === 'subagent' && event.agent_id && (!event.requires_agent_tool || ledger.hasTool(event.agent_id))) {
        observed.add(event.agent_id)
      }
      ledger.ingest(event, this.claude)
    }
    return ledger.read(false).filter(row => observed.has(row.id))
  }

  private project(item: AgentEvent): AgentEvent | undefined {
    if (item.kind === 'subagent' && agentId(item.agent_id)) {
      return { kind: 'subagent', agent_id: item.agent_id, status: item.status,
        label: text(item.label), task: text(item.task), model: text(item.model), summary: text(item.summary),
        requires_agent_tool: item.requires_agent_tool === true }
    }
    if (!this.claude) return
    if ((item.kind === 'tool' || item.kind === 'tool_use') && agentId(item.id) && (item.name === 'Agent' || item.name === 'Task') && item.input) {
      return { kind: 'tool', id: item.id, name: item.name, input: { prompt: text(item.input.prompt),
        subagent_type: text(item.input.subagent_type), description: text(item.input.description), model: text(item.input.model),
        run_in_background: item.input.run_in_background === true } }
    }
    const id = item.tool_use_id ?? item.id
    if (item.kind === 'tool_result' && agentId(id)) {
      const content = typeof item.content === 'string' ? item.content : ''
      return { kind: 'tool_result', tool_use_id: id, is_error: item.is_error === true,
        content: item.is_error ? text(content) : /<status>\s*async_launched\s*<\/status>/i.test(content) ? '<status>async_launched</status>' : '' }
    }
  }
}
