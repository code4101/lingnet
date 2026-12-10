import { useEffect, useRef, useState } from 'react'
import { ChevronRight, FileSearch, Files, Globe, ListTree, Pencil, Terminal, Wrench } from 'lucide-react'
import { api, RequestError } from './client.ts'
import type { ToolActivity } from './domain.ts'
import { canonicalToolName, toolParameters, toolSummary, toolVerb } from './tool-label.ts'
import './execution-process.css'

const toolTypes = {
  command: { verb: '运行', unit: '条命令', Icon: Terminal },
  read: { verb: '读取', unit: '个文件', Icon: Files },
  write: { verb: '写入', unit: '个文件', Icon: Pencil },
  edit: { verb: '编辑', unit: '个文件', Icon: Pencil },
  search: { verb: '搜索', unit: '次', Icon: FileSearch },
  web: { verb: '搜索网页', unit: '次', Icon: Globe },
  fetch: { verb: '获取', unit: '个网页', Icon: Globe },
  other: { verb: '调用', unit: '次工具', Icon: Wrench },
} as const
const aliases = new Map<string, keyof typeof toolTypes>([
  ['bash', 'command'], ['command_execution', 'command'], ['命令执行', 'command'],
  ['read', 'read'], ['read_file', 'read'], ['read_text_file', 'read'], ['读取文件', 'read'],
  ['write', 'write'], ['write_file', 'write'], ['写入文件', 'write'],
  ['edit', 'edit'], ['multiedit', 'edit'], ['notebookedit', 'edit'], ['file_change', 'edit'], ['文件修改', 'edit'],
  ['grep', 'search'], ['glob', 'search'], ['websearch', 'web'], ['web_search', 'web'], ['网页搜索', 'web'], ['webfetch', 'fetch'],
])
function toolType(name: string) { return toolTypes[aliases.get(name.toLowerCase()) ?? 'other'] }

function details(row: ToolActivity, input?: Record<string, unknown>) {
  const name = canonicalToolName(row.name)
  if (!input) return row.input?.text
  if (name === 'Bash' && typeof input.command === 'string') return '$ ' + input.command
  if (name === 'Edit' && typeof input.old_string === 'string') {
    const lines = (text: unknown, mark: string) => String(text ?? '').split('\n').map(line => `${mark} ${line}`).join('\n')
    return `${input.file_path}\n${lines(input.old_string, '-')}\n${lines(input.new_string, '+')}`
  }
  if (name === 'Write' && typeof input.content === 'string') return `${input.file_path}\n\n${input.content}`
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    const marks: Record<string, string> = { completed: '☑', in_progress: '◐', pending: '☐' }
    return input.todos.map(todo => `${marks[(todo as { status: string }).status] ?? '☐'} ${(todo as { content: string }).content}`).join('\n')
  }
  return row.input?.text
}

export function groupLabel(rows: ToolActivity[]) {
  const counts = new Map<(typeof toolTypes)[keyof typeof toolTypes], number>()
  for (const row of rows) {
    const type = toolType(row.name)
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  const actions = [...counts].map(([{ verb, unit }, count]) => `${verb} ${count} ${unit}`).join('、')
  const failed = rows.filter(row => row.status === 'failed' || row.status === 'denied').length
  return '已' + actions + (failed ? `（${failed} 次失败）` : '')
}

function ToolOutput({ output, open }: { output: NonNullable<ToolActivity['output']>; open: boolean }) {
  const [text, setText] = useState<string>()
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController>(null)
  const loaded = useRef(false)
  const attachment = output.full
  useEffect(() => () => request.current?.abort(), [])

  async function read() {
    if (!attachment || request.current || loaded.current) return
    const controller = new AbortController()
    request.current = controller
    setReading(true)
    setError('')
    try {
      const result = await api.readToolOutput(attachment, controller.signal)
      if (!controller.signal.aborted) { loaded.current = true; setText(result) }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof RequestError ? cause.message : '无法读取完整工具结果')
    } finally {
      request.current = null
      if (!controller.signal.aborted) setReading(false)
    }
  }

  useEffect(() => { if (open) void read() }, [open])
  const shortened = text === undefined && output.length > [...output.text].length
  return <section className="execution-output"><pre>{text ?? (output.text || '（无输出）')}</pre>
    {shortened && <small>原文共 {output.length} 字，当前显示摘录</small>}
    {reading && <p role="status">正在取回全文</p>}
    {error && <p role="alert">{error}</p>}
    {error && attachment && <button className="plain" type="button" onClick={() => void read()}>重试读取全文</button>}
  </section>
}

export function ToolCard({ row, visible }: { row: ToolActivity; visible: boolean }) {
  const [open, setOpen] = useState(false)
  const [visited, setVisited] = useState(false)
  const input = toolParameters(row)
  const { Icon } = toolType(row.name)
  const action = toolVerb(row.name)
  const label = row.status === 'running' ? `正在${action}` : row.status === 'completed' ? `${action}完成`
    : row.status === 'failed' ? `${action}失败` : row.status === 'denied' ? `${action}未获许可` : `${action}状态待确认`
  const title = toolSummary(row, input) || (action.includes(canonicalToolName(row.name)) ? '' : row.name)
  return <div className="execution-tool" data-state={row.status}>
    {row.input || row.output ? <button className="execution-heading" type="button" title={title} aria-expanded={open}
      onClick={() => { setVisited(true); setOpen(value => !value) }}>
      <Icon size={14} /><span className="execution-label">{label}</span><span className="execution-summary">{title}</span><ChevronRight size={13} />
    </button> : <div className="execution-heading" title={title}>
      <Icon size={14} /><span className="execution-label">{label}</span><span className="execution-summary">{title}</span>
    </div>}
    <div className="execution-details" hidden={!open}>
      {open && row.input && <section><pre>{details(row, input)}</pre>
        {row.input.length > [...row.input.text].length && <small>原文共 {row.input.length} 字，当前显示摘录</small>}
      </section>}
      {visited && row.output && <ToolOutput key={row.output.full?.id ?? row.id} output={row.output} open={visible && open} />}
    </div>
  </div>
}

/** 对齐一代 formatDuration：30秒、4分钟 21秒、1小时 2分钟。 */
export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 ? `${minutes}分钟 ${seconds % 60}秒` : `${minutes}分钟`
  return minutes % 60 ? `${Math.floor(minutes / 60)}小时 ${minutes % 60}分钟` : `${Math.floor(minutes / 60)}小时`
}

/** 对齐一代 ToolGroup：连续多次工具调用合成一行「已运行 3 条命令」，默认收起，点开逐条看。 */
export function ToolGroup({ rows, visible }: { rows: ToolActivity[]; visible: boolean }) {
  const [open, setOpen] = useState(false)
  return <div className="execution-group">
    <button className="execution-heading" type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ListTree size={14} /><span>{groupLabel(rows)}</span><ChevronRight size={13} />
    </button>
    <div className="execution-body execution-nested" hidden={!open}>
      {rows.map(row => <ToolCard key={row.id} row={row} visible={visible && open} />)}
    </div>
  </div>
}

/** 对齐一代 TranscriptProcess：一轮结束后过程折叠成「用时 …」一行；进行中的一轮直接展开（多条工具合成一行，单条直接显示）。 */
export function ExecutionProcess({ rows, active, label }: { rows: ToolActivity[]; active: boolean; label?: string }) {
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { if (!active) setExpanded(false) }, [active])
  const fold = !active && label !== undefined
  const visible = !fold || expanded
  // 折叠后保持已挂载（只隐藏），重新展开时保留逐条展开状态和已取回的全文，不重复读取
  const [shown, setShown] = useState(visible)
  if (visible && !shown) setShown(true)
  const steps = rows.length > 1 ? <ToolGroup rows={rows} visible={visible} /> : rows[0] && <ToolCard row={rows[0]} visible={visible} />
  return <div className="execution-process" role="group" aria-label="执行记录">
    {fold && <button className="execution-fold" type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {label}<ChevronRight size={12} />
    </button>}
    {shown && <div className="execution-steps" hidden={!visible}>{steps}</div>}
  </div>
}
