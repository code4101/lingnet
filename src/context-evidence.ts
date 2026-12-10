import type { ChatMessage, ToolActivity } from './domain.ts'

type ContextReference = { kind: 'skill' | 'instruction'; label: string; field: 'skill' | 'file_path' }
const fileReaders = new Set(['read', 'read_file', 'read_text_file'])

function safeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !!value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}

function contextToolName(tool: string) {
  const name = tool.toLowerCase().split(/__|[/.]/).at(-1)
  return name && (name === 'skill' || fileReaders.has(name)) ? name : undefined
}

function contextReference(name: string, input: unknown): ContextReference | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { skill, file_path, path, file } = input as Record<string, unknown>
  if (name === 'skill') return safeLabel(skill) ? { kind: 'skill', label: skill, field: 'skill' } : undefined
  const label = file_path ?? path ?? file
  if (!safeLabel(label)) return
  const basename = label.replaceAll('\\', '/').split('/').at(-1) ?? ''
  if (/^SKILL\.md$/i.test(basename)) return { kind: 'skill', label, field: 'file_path' }
  if (/^(AGENTS?(?:\.override)?|CLAUDE(?:\.local)?)\.md$/i.test(basename)) {
    return { kind: 'instruction', label, field: 'file_path' }
  }
}

/** Store the name or path proving the action, without the rest of the native tool payload. */
export function contextToolInput(tool: string, input: unknown): ToolActivity['input'] {
  const name = contextToolName(tool)
  const reference = name && contextReference(name, input)
  if (!reference) return
  const text = JSON.stringify({ [reference.field]: reference.label })
  return { text, length: Array.from(text).length }
}

export function sessionContextEvidence(messages: readonly ChatMessage[]) {
  const found = new Map<string, Pick<ContextReference, 'kind' | 'label'> & { tool: string; status: ToolActivity['status'] }>()
  for (const message of messages) for (const activity of message.activity ?? []) {
    const input = activity.input
    const name = contextToolName(activity.name)
    if (!name || !input || input.length > Array.from(input.text).length) continue
    let parsed: unknown
    try { parsed = JSON.parse(input.text) } catch { continue }
    const reference = contextReference(name, parsed)
    if (reference) {
      const { kind, label } = reference
      found.set(`${kind}:${label}`, { kind, label, tool: activity.name, status: activity.status })
    }
  }
  return [...found.values()]
}
