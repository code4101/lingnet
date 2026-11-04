import type { ChatItem } from '../api'
import { splitFileNote, type DisplayItem } from './display'
import { formatDuration } from './time'

/** 消息流的折叠规则：本机对话与终端镜像共用。 */
export type RunStep = Extract<DisplayItem, { kind: 'tool' | 'thinking' }>
export type Step = { key: string; item: DisplayItem } | { key: string; steps: RunStep[] }
export type Block = { key: string; item: DisplayItem } | { key: string; steps: Step[]; label: string } | { key: string; run: RunStep[] }

/** 一轮的最终回复：其后（跳过结果行和报错）是下一条提问或列表末尾；running 时最后一轮还没结束。 */
export function turnEndKeys(items: DisplayItem[], running: boolean): Set<string> {
  const ends = new Set<string>()
  let closed = !running
  for (let i = items.length - 1; i >= 0; i--) {
    const entry = items[i]!
    if (entry.kind === 'user' || entry.kind === 'image') closed = true
    else if (entry.kind === 'text' && closed) { ends.add(entry.key); closed = false }
    else if (entry.kind !== 'result' && entry.kind !== 'error') closed = false
  }
  return ends
}

/** 过程里连续的工具调用合成一行；Claude 每次调用工具前都会先思考，其间的思考一并收进去。 */
export function toSteps(list: DisplayItem[]): Step[] {
  const steps: Step[] = []
  let run: RunStep[] = []
  const flush = () => {
    if (run.filter(item => item.kind === 'tool').length > 1) steps.push({ key: `g${run[0]!.key}`, steps: run })
    else for (const item of run) steps.push({ key: item.key, item })
    run = []
  }
  for (const item of list) {
    if (item.kind === 'tool' || item.kind === 'thinking') run.push(item)
    else { flush(); steps.push({ key: item.key, item }) }
  }
  flush()
  return steps
}

/** 一轮结束后把过程折叠成「用时 …」一行，与 Codex 一致；进行中的一轮全部展开。 */
export function buildBlocks(items: DisplayItem[], turnEnds: Set<string>): Block[] {
  const result: Block[] = []
  let buffer: DisplayItem[] = []
  let turnStart: number | undefined
  // 还没结束的一轮不折叠，但连续工具调用照样合成一行（只有一条时单独显示）
  const flush = () => {
    for (const step of toSteps(buffer)) result.push('steps' in step ? { key: step.key, run: step.steps } : step)
    buffer = []
  }
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'image') {
      flush()
      result.push({ key: item.key, item })
      if (item.kind === 'user') turnStart = item.ts
    } else if (item.kind === 'text' && turnEnds.has(item.key)) {
      if (buffer.length) {
        const label = turnStart && item.ts ? `用时 ${formatDuration(item.ts - turnStart)}` : '处理过程'
        result.push({ key: `p${buffer[0]!.key}`, steps: toSteps(buffer), label })
      }
      buffer = []
      result.push({ key: item.key, item })
    } else buffer.push(item)
  }
  flush()
  return result
}

/** 追加已经完整的条目（会话记录里读出来的）：工具结果并入对应的工具调用卡片，相邻的思考接成一块。 */
export function appendCompleted(items: DisplayItem[], list: ChatItem[], nextKey: () => string) {
  for (const item of list) {
    if (item.kind === 'tool_result') {
      const tool = [...items].reverse().find(entry => entry.kind === 'tool' && entry.id === item.tool_use_id)
      if (tool && tool.kind === 'tool') tool.result = { content: item.content, is_error: item.is_error, truncated: item.truncated, more: item.more }
      continue
    }
    if (item.kind === 'thinking') {
      const last = items[items.length - 1]
      if (last?.kind === 'thinking') last.text = `${last.text}\n\n${item.text}`
      else items.push({ key: nextKey(), kind: 'thinking', text: item.text })
    } else if (item.kind === 'image') pushImage(items, item.src, nextKey)
    else if (item.kind === 'user') pushUser(items, { key: nextKey(), kind: 'user', text: item.text, ts: item.ts, mid: item.mid })
    else if (item.kind === 'tool' || item.kind === 'result') items.push({ key: nextKey(), ...item })
    else items.push({ key: nextKey(), kind: item.kind, text: item.text, ts: item.ts, mid: item.mid })
  }
}

const IMAGE_TAG = /\[Image #\d+\]/g
type UserItem = Extract<DisplayItem, { kind: 'user' }>

/**
 * 同一条提问里的文字和图片在记录里是分开的几段（有的图在前，有的文字在前并带 [Image #n]），合成一条显示：
 * 图片跟在还有 [Image #n] 没对上图的提问后面就并进去，否则先单独放着，等紧跟的文字来认领。
 */
export function pushImage(items: DisplayItem[], src: string, nextKey: () => string) {
  const last = items[items.length - 1]
  if (last?.kind === 'user' && (last.images?.length ?? 0) < (last.text.match(IMAGE_TAG)?.length ?? 0)) {
    last.images = [...(last.images ?? []), src]
    return
  }
  items.push({ key: nextKey(), kind: 'image', src })
}

/** 提问文字收下紧挨在它前面、还没归属的图片；文末的文件附件清单拆成 files。 */
export function pushUser(items: DisplayItem[], user: UserItem) {
  if (!user.files) {
    const { text, files } = splitFileNote(user.text)
    if (files.length) user = { ...user, text, files }
  }
  const images: string[] = []
  for (let last = items[items.length - 1]; last?.kind === 'image'; last = items[items.length - 1]) {
    images.unshift(last.src)
    items.pop()
  }
  items.push(images.length ? { ...user, images: [...images, ...(user.images ?? [])] } : user)
}
