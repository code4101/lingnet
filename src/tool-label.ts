import type { ToolActivity } from './domain.ts'

const nativeNames = new Map([
  ['command_execution', 'Bash'], ['命令执行', 'Bash'], ['file_change', 'Edit'], ['文件修改', 'Edit'],
  ['web_search', 'WebSearch'], ['网页搜索', 'WebSearch'], ['read_file', 'Read'], ['read_text_file', 'Read'], ['write_file', 'Write'],
  ['apply_patch', 'Edit'],
])

/** 对齐一代 toolSummary / toolVerb：按工具名取一行摘要和动作。 */
export const canonicalToolName = (name: string) => nativeNames.get(name) ?? name

export function toolParameters(row: ToolActivity): Record<string, unknown> | undefined {
  if (!row.input) return undefined
  try {
    const data = JSON.parse(row.input.text)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { /* Stored parameters can also be plain text or a truncated preview. */ }
}

export function toolSummary(row: ToolActivity, input = toolParameters(row)): string {
  if (!input) return ''
  const name = canonicalToolName(row.name)
  const pick = (...keys: string[]) => keys.map(key => input[key]).find((value): value is string => typeof value === 'string' && !!value)
  switch (name) {
    case 'Bash': return pick('description', 'command') ?? ''
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': return pick('file_path', 'notebook_path') ?? ''
    case 'Grep': case 'Glob': return [pick('pattern'), pick('path')].filter(Boolean).join('  ·  ')
    case 'WebFetch': return pick('url') ?? ''
    case 'WebSearch': return pick('query') ?? ''
    case 'Task': case 'Agent': return pick('description') ?? ''
    case 'TodoWrite': return Array.isArray(input.todos) ? `${input.todos.length} 项待办` : ''
    default: return pick('description', 'command', 'file_path', 'path', 'url', 'query', 'prompt') ?? ''
  }
}

export function toolVerb(rowName: string): string {
  const name = canonicalToolName(rowName)
  if (name.startsWith('mcp__')) return `调用 ${name.split('__').pop()}`
  switch (name) {
    case 'Bash': return '运行'
    case 'Read': return '读取'
    case 'Write': return '写入'
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return '编辑'
    case 'Grep': case 'Glob': return '搜索'
    case 'WebFetch': return '获取网页'
    case 'WebSearch': return '搜索网页'
    case 'ImageGeneration': return '生成图片'
    case 'Task': case 'Agent': return '派出子代理'
    case 'TodoWrite': return '更新待办'
    case 'Skill': return '使用技能'
    default: return `调用 ${name}`
  }
}

/** 正在执行的工具也显示具体动作，而不是笼统的「正在执行工具」。 */
export function runningToolLabel(row: ToolActivity): string {
  const action = toolVerb(row.name)
  const detail = toolSummary(row)
  const clipped = [...detail].length > 40 ? `${[...detail].slice(0, 40).join('')}…` : detail
  return `正在${action}${clipped ? ` ${clipped}` : ''}`
}
