import { branchPrompt } from '../src/branch.ts'

export interface HandoffMessage {
  role: 'user' | 'assistant'
  text: string
}

export const handoffRecentParts = 60
export const handoffPartCharacters = 4000
const attachmentLimit = 128 * 1024
const branchDocumentCharacters = 240_000

function formatHandoffPart({ role, text }: HandoffMessage) {
  const clean = text.replace(/[\x00-\x08\x0b\x0e-\x1f\x7f]/g, '').trim()
  const part = `## ${role === 'user' ? '用户' : '助手'}\n\n${clean}`
  if (part.length <= handoffPartCharacters) return part
  // Avoid splitting a supplementary Unicode character at the boundary.
  return part.slice(0, handoffPartCharacters).replace(/[\uD800-\uDBFF]$/, '') + '\n…（截断）'
}

/** The Markdown retained in the new session is the same document the runner receives. */
export function sessionHandoff(source: { ai: string; id: string; name: string; cwd?: string | null; nativeId?: string },
  first: HandoffMessage, recent: readonly HandoffMessage[], omitted: boolean) {
  const title = `会话 ${source.id} 交接`
  const history = `#sessions/${source.ai}/${encodeURIComponent(source.id)}`
  const document = [
    `# ${title}`,
    `用户在灵网选择了「换新」。本线程接替「${source.name}」继续。`,
    `完整历史可在原会话 ${history} 查阅。`,
    source.nativeId ? `原生线程编号 ${source.nativeId}` : '',
    source.cwd ? `工作目录 ${source.cwd}` : '',
    '以下保留首条提问和最近的对话正文。',
    formatHandoffPart(first), ...(omitted ? ['## …（中间省略）'] : []), ...recent.map(formatHandoffPart),
  ].filter(Boolean).join('\n\n')
  return {
    prompt: `换新：请先读附上的「会话交接.md」（如有分段，按编号阅读），接上原会话 ${source.id} 的背景和进度。用一两句话说明接上了哪件事、还有什么没做完，然后等我的下一条指示。`,
    file: { name: '会话交接.md', type: 'text/markdown', bytes: Buffer.from(document + '\n') },
  }
}

/**
 * 分支只复制所选消息之前的上下文，让新会话可以从同一现场换一种走法。
 * 超过预算时保留首条提问和离分支点最近的部分，中间明确标记省略。
 */
export function sessionBranchHandoff(source: { ai: string; id: string; name: string; cwd?: string | null; nativeId?: string },
  messages: readonly HandoffMessage[], anchor: { id: string; role: HandoffMessage['role']; at: number; ordinal: number }) {
  const history = `#sessions/${source.ai}/${encodeURIComponent(source.id)}`
  const parts = messages.map(formatHandoffPart)
  const total = parts.reduce((sum, part) => sum + part.length + 2, 0)
  let selected = parts
  if (total > branchDocumentCharacters) {
    selected = []
    let used = 0
    for (let index = parts.length - 1; index >= 1; index--) {
      const part = parts[index]!
      if (used + part.length + 2 > branchDocumentCharacters - handoffPartCharacters * 2) break
      selected.unshift(part)
      used += part.length + 2
    }
    selected = [parts[0]!, '## …（中间省略）', ...selected]
  }
  const document = [
    `# 分支上下文`,
    `从「${source.name}」的第 ${anchor.ordinal} 条消息（${anchor.role === 'user' ? '用户提问' : '助手回复'}，${new Date(anchor.at).toISOString()}）之前分支。`,
    `原会话 ${history}，分支点之后的内容没有带过来。`,
    source.nativeId ? `原生线程编号 ${source.nativeId}` : '',
    source.cwd ? `工作目录 ${source.cwd}` : '',
    selected.length ? '以下是分支点之前的对话：' : '分支点位于会话开头，没有更早的对话。',
    ...selected,
  ].filter(Boolean).join('\n\n')
  return {
    prompt: branchPrompt(source.name),
    file: { name: '分支上下文.md', type: 'text/markdown', bytes: Buffer.from(document + '\n') },
  }
}

/** Internally generated excerpts may exceed one input attachment's transport allowance. */
export function handoffAttachmentParts(file: { name: string; bytes: Uint8Array }) {
  if (file.bytes.length <= attachmentLimit) return [[file]]
  const parts: (typeof file)[][] = []
  let start = 0
  while (start < file.bytes.length) {
    let end = Math.min(start + attachmentLimit, file.bytes.length)
    // A continuation byte belongs to the preceding character; split before that character.
    while (end < file.bytes.length && (file.bytes[end]! & 0xc0) === 0x80) end--
    parts.push([{ name: `${file.name}（第 ${parts.length + 1} 部分）`, bytes: file.bytes.subarray(start, end) }])
    start = end
  }
  return parts
}