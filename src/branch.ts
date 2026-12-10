export interface BranchOrigin {
  parentName: string
  messageId: string
  /** 草稿还没有原生线程，在轨道上画成虚线节点。 */
  provisional?: boolean
}

const head = '【分支】接续「'
const tail = '」在所选消息之前的对话，详见附件「分支上下文.md」。\n\n'

/** 名称只用于这段内部提示，压成一行后再嵌入，避免换行破坏前缀识别。 */
const oneLine = (name: string) => name.replace(/\s+/g, ' ').trim() || '原会话'

export const branchPrompt = (parentName: string) => head + oneLine(parentName) + tail

function branchPromptEnd(text: string) {
  if (!text.startsWith(head)) return -1
  const end = text.indexOf(tail, head.length)
  return end < 0 ? -1 : end + tail.length
}

export function withoutBranchPrompt(text: string) {
  const end = branchPromptEnd(text)
  return end < 0 ? text : text.slice(end)
}

export function hasBranchPrompt(text: string) {
  return branchPromptEnd(text) >= 0
}
