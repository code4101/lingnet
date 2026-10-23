/** 工具调用的一行摘要，与终端里 Claude Code 的显示习惯一致。 */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]) => keys.map(key => input[key]).find(value => typeof value === 'string' && value) as string | undefined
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

/** 工具动作的中文说法：运行中「正在运行」、完成「已运行」、出错「运行失败」。 */
export function toolVerb(name: string): string {
  if (name.startsWith('mcp__')) return `调用 ${name.split('__').pop()}`
  switch (name) {
    case 'Bash': return '运行'
    case 'Read': return '读取'
    case 'Write': return '写入'
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return '编辑'
    case 'Grep': case 'Glob': return '搜索'
    case 'WebFetch': return '获取网页'
    case 'WebSearch': return '搜索网页'
    case 'Task': case 'Agent': return '派出子代理'
    case 'TodoWrite': return '更新待办'
    case 'Skill': return '使用技能'
    default: return `调用 ${name}`
  }
}

/** 展开详情：命令、编辑差异等按原文展示，其余显示 JSON。 */
export function toolDetail(name: string, input: Record<string, unknown>): string {
  if (name === 'Bash' && typeof input.command === 'string') return `$ ${input.command}`
  if (name === 'Edit' && typeof input.old_string === 'string') {
    const lines = (text: unknown, mark: string) => String(text ?? '').split('\n').map(line => `${mark} ${line}`).join('\n')
    return `${input.file_path}\n${lines(input.old_string, '-')}\n${lines(input.new_string, '+')}`
  }
  if (name === 'Write' && typeof input.content === 'string') return `${input.file_path}\n\n${input.content}`
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    const marks: Record<string, string> = { completed: '☑', in_progress: '◐', pending: '☐' }
    return input.todos.map(todo => `${marks[(todo as { status: string }).status] ?? '☐'} ${(todo as { content: string }).content}`).join('\n')
  }
  return JSON.stringify(input, null, 2)
}
