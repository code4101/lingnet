/** 页面上的消息条目。ts：发送或完成时间（毫秒），悬停时显示。 */
export type DisplayItem =
  // mid：消息 id（来自会话记录），有它才能标注反馈；images：随这条消息发的图片，按文中 [Image #n] 的出现顺序对应；
  // files：随这条消息发的其他文件（存在 AI 所在节点的上传目录里，可预览、重新下载）。
  // steered：运行中引导进这一轮的（只在当前页面里标出，会话记录里不区分）。
  | { key: string; kind: 'user'; text: string; ts?: number; mid?: string; images?: string[]; files?: FileRef[]; steered?: boolean }
  /** 灰色单行提示，如目标自动续跑时发的那段提示（不当成用户消息显示）。 */
  | { key: string; kind: 'note'; text: string; ts?: number; retry?: boolean; gaveUp?: boolean }
  /** retry：AI 自己在重连（Reconnecting... n/5），连续几次合成一行、灰色显示，不当错误。 */
  | { key: string; kind: 'error'; text: string; retry?: boolean; notice?: boolean }
  // live：正在逐字输出，结束时就地替换为完整内容（不删除重建，避免插件改动 DOM 后内容丢失）；usage：本轮轮数与费用。
  | { key: string; kind: 'text'; text: string; live?: boolean; ts?: number; usage?: string; mid?: string }
  // startedAt：开始等待思考的时间，思考中计时；base：接续上一段思考时之前几段的文字。
  | { key: string; kind: 'thinking'; text: string; live?: boolean; startedAt?: number; base?: string }
  | { key: string; kind: 'tool'; id: string; name: string; input: Record<string, unknown>; result?: ToolResult }
  | { key: string; kind: 'result'; text: string; error: boolean }
  // 找不到所属提问的图片（只发了图）单独成条。
  | { key: string; kind: 'image'; src: string }

/** 随提问发出的非图片文件。 */
export interface FileRef { path: string; name: string; size: number }

const FILE_NOTE = '\n\n附件（已保存在本机）：\n'
const FILE_LINE = /^- (.+?)（(.*)，(\d+) 字节）$/

/** 会话记录里文件附件是提问末尾的「附件（已保存在本机）：」清单（见后端 with_file_note），拆成正文和文件列表。 */
export function splitFileNote(text: string): { text: string; files: FileRef[] } {
  const at = ('\n\n' + text).lastIndexOf(FILE_NOTE)
  if (at < 0) return { text, files: [] }
  const lines = ('\n\n' + text).slice(at + FILE_NOTE.length).split('\n')
  const files = lines.map(line => FILE_LINE.exec(line)).filter((m): m is RegExpExecArray => !!m)
    .map(m => ({ path: m[1]!, name: m[2]!, size: Number(m[3]) }))
  if (files.length !== lines.length) return { text, files: [] }
  return { text: text.slice(0, Math.max(0, at - 2)).trimEnd(), files }
}

/** truncated：content 只是开头，值为全文字数；more 取全文。 */
export interface ToolResult { content: string; is_error: boolean; truncated?: number; more?: () => Promise<string> }
