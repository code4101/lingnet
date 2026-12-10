import type { RequestToolApproval } from './tool-approvals.ts'
import { workspaceToolPath } from './work-directories.ts'

const fileTools = ['Read', 'Glob', 'Grep', 'Edit', 'Write']
const hostedOnlyTools = ['Bash', 'PowerShell', 'Skill']
const hostedTools = [...fileTools, ...hostedOnlyTools]
export const isClaudeFileTool = (tool: string) => fileTools.includes(tool)
export const claudeHostSettings = { disableAllHooks: true, permissions: { ask: [...hostedTools, 'mcp__lingnet'] } }

export function claudeApprovalArgs(hosted: boolean, mcpConfig: object) {
  return [
    ...(hosted ? ['--setting-sources', 'user'] : ['--safe-mode', '--restricted']), '--strict-mcp-config',
    '--mcp-config', JSON.stringify(mcpConfig), '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio',
    '--tools', (hosted ? hostedTools : fileTools).join(','),
  ]
}

export class ClaudePermissions {
  private pending = new Map<string, AbortController>()
  private seen = new Set<string>()
  private closed = false
  private readonly approve: RequestToolApproval
  private readonly write: (message: object) => void
  private readonly heartbeat: () => void
  private readonly hostedCwd?: string

  constructor(approve: RequestToolApproval, write: (message: object) => void, heartbeat: () => void, hostedCwd?: string) {
    this.approve = approve
    this.write = write
    this.heartbeat = heartbeat
    this.hostedCwd = hostedCwd
  }

  get waiting() { return this.pending.size > 0 }

  read(event: Record<string, unknown>) {
    const id = event.request_id
    if (typeof id !== 'string' || id.length === 0 || id.length > 200 || this.closed) return
    if (event.type === 'control_cancel_request') {
      const cancel = this.pending.get(id)
      this.pending.delete(id)
      cancel?.abort()
      this.heartbeat()
      return
    }
    if (event.type !== 'control_request' || this.seen.has(id)) return
    this.seen.add(id)
    const request = event.request as { subtype?: string; tool_name?: string; input?: Record<string, unknown> } | undefined
    if (request?.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Unsupported control request' } })
      return
    }
    const tool = request.tool_name ?? ''
    const input = request.input
    const display = JSON.stringify(input, null, 2)
    const knownTool = this.hostedCwd ? hostedTools.includes(tool) || /^mcp__lingnet__[\w-]+$/.test(tool) : isClaudeFileTool(tool)
    if (!input || typeof input !== 'object' || Array.isArray(input) || !display || display.length > 16000 ||
      !knownTool || this.pending.size >= 8) return this.reply(id, false)
    if (this.hostedCwd && isClaudeFileTool(tool)) {
      const searches = tool === 'Glob' || tool === 'Grep'
      const path = searches ? input.path ?? '.' : input.file_path
      if (typeof path !== 'string' || !workspaceToolPath(this.hostedCwd, path, searches)) return this.reply(id, false)
    }

    const cancel = new AbortController()
    this.pending.set(id, cancel)
    this.heartbeat()
    void this.approve({ tool, input: display }, cancel.signal).catch(() => false).then(allow => {
      if (this.pending.get(id) !== cancel) return
      this.pending.delete(id)
      this.reply(id, allow, input)
      this.heartbeat()
    })
  }

  close() {
    this.closed = true
    for (const cancel of this.pending.values()) cancel.abort()
    this.pending.clear()
    this.seen.clear()
  }

  private reply(id: string, allow: boolean, input?: object) {
    const decision = allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: '用户未批准本次操作' }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response: decision } })
  }
}
