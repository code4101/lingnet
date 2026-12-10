import type { Harness } from './domain.ts'

export interface AttachmentBytes {
  id?: string
  name: string
  bytes: Uint8Array
}

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
export const isInlineImageType = (type: string): type is ImageMime => /^image\/(png|jpeg|webp|gif)$/.test(type)

/** 排队附件的图片判定：与 QueuedAttachment 的预览条件保持一致。 */
export function isQueuedImage(file: { type: string; name: string }) {
  return isInlineImageType(file.type) || /\.(png|jpe?g|webp|gif)$/i.test(file.name)
}

/** 按消息内的图片顺序生成一代的 [Image #n] 标识；非图片不编号，按原顺序保持编号连续。 */
export function imageAttachmentLabels<T extends { type: string; name: string }>(files: readonly T[]) {
  const labels = new Map<T, string>()
  let image = 0
  for (const file of files) if (isQueuedImage(file)) labels.set(file, `[Image #${++image}]`)
  return labels
}

/** 对齐 Claude Code：图片标识内嵌在正文的粘贴位置，而不是只作为附件卡片展示。 */
export function insertImageMarkers(text: string, start: number, end: number, labels: readonly string[]) {
  const from = Math.max(0, Math.min(start, text.length))
  const to = Math.max(from, Math.min(end, text.length))
  return text.slice(0, from) + labels.join('') + text.slice(to)
}

/** 正文标识按出现顺序对应图片；把图片附件排成标识顺序，再把序号收敛为 1..n。 */
export function alignImageMarkers<T extends { type: string; name: string }>(text: string, files: readonly T[]) {
  const labels = imageAttachmentLabels(files)
  const byLabel = new Map<string, T>()
  for (const file of files) {
    const label = labels.get(file)
    if (label) byLabel.set(label, file)
  }
  const referenced = new Set<T>()
  for (const match of text.matchAll(/\[Image #\d+\]/g)) {
    const file = byLabel.get(match[0])
    if (file) referenced.add(file)
  }
  const images = files.filter(file => labels.has(file))
  const sequence = [...referenced, ...images.filter(file => !referenced.has(file))]
  let image = 0
  let cursor = 0
  // 非图片附件保持原来的位置，只按正文标识顺序重排图片槽位。
  return {
    files: files.map(file => labels.has(file) ? sequence[cursor++]! : file),
    text: text.replace(/\[Image #\d+\]/g, () => `[Image #${++image}]`),
  }
}

/** 移除一张图片时同时删掉它的正文标识，剩余标识按图片顺序重新编号。 */
export function removeImageMarker(text: string, label: string) {
  const at = text.indexOf(label)
  if (at < 0) return text
  let image = 0
  return (text.slice(0, at) + text.slice(at + label.length)).replace(/\[Image #\d+\]/g, () => `[Image #${++image}]`)
}

/** 运行器收到的正文不包含输入框占位标识；图片本身按附件顺序作为内容块另行发送。 */
export function withoutImageMarkers(text: string) {
  return text.replace(/\[Image #\d+\]/g, '')
}

/** 与官方 Claude Code 对齐：正文保留 [Image #n]，图片再作为内容块附上；
 *  其他运行器不认这个标识，只把图片按附件送达。 */
export function runnerText(ai: Harness, text: string) {
  return ai === 'claude-code' ? text : withoutImageMarkers(text)
}

export function clipboardFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files).filter(file => file.size > 0)
  if (files.length) return files
  return Array.from(data.items).flatMap(item => {
    const file = item.kind === 'file' ? item.getAsFile() : null
    return file?.size ? [file] : []
  })
}

/**
 * 剪贴板里的 File 只是对当前剪贴板内容的引用，换会话或剪贴板变化后可能读不出来。
 * 粘贴当下就把字节复制成内存 File，草稿后续预览、切会话和发送都用这份副本。
 */
export async function snapshotFiles(files: File[]): Promise<File[]> {
  return Promise.all(files.map(async file => {
    try {
      const bytes = await file.arrayBuffer()
      return new File([bytes], file.name, { type: file.type, lastModified: file.lastModified })
    } catch {
      return file
    }
  }))
}

export async function readClipboardImages(clipboard: Pick<Clipboard, 'read'> | undefined): Promise<File[]> {
  if (!clipboard?.read) return []
  const items = await clipboard.read()
  const images = await Promise.all(items.map(async item => {
    const type = item.types.find(isInlineImageType)
    if (!type) return
    const blob = await item.getType(type)
    if (!blob.size) return
    return new File([blob], '粘贴的图片.' + type.slice('image/'.length), { type })
  }))
  return images.filter((file): file is File => file !== undefined)
}
type NativeAttachment = AttachmentBytes & (
  { kind: 'image'; mime: ImageMime } | { kind: 'document'; mime: 'application/pdf' } |
  { kind: 'text'; text: string } | { kind: 'file' }
)

const MiB = 1024 * 1024
const textLimit = 128 * 1024
export const nativeAttachmentTypes = 'PNG、JPEG、WebP、GIF 图片和 UTF-8 文本文件'

function starts(bytes: Uint8Array, signature: number[], offset = 0) {
  return bytes.length >= signature.length + offset && signature.every((byte, index) => bytes[index + offset] === byte)
}

export function imageMime(bytes: Uint8Array): ImageMime | undefined {
  if (starts(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) return 'image/png'
  if (starts(bytes, [255, 216, 255])) return 'image/jpeg'
  if (starts(bytes, [82, 73, 70, 70]) && starts(bytes, [87, 69, 66, 80], 8)) return 'image/webp'
  if (starts(bytes, [71, 73, 70, 56, 55, 97]) || starts(bytes, [71, 73, 70, 56, 57, 97])) return 'image/gif'
}

export function nativeAttachmentSizes(files: readonly { size: number }[]) {
  if (files.length > 10) throw new Error('一条消息最多附带 10 个文件')
  if (files.some(file => file.size === 0)) throw new Error('附件为空，请重新选择文件')
  if (files.some(file => file.size > 5 * MiB)) throw new Error('单个附件不能超过 5 MiB')
  if (files.reduce((sum, file) => sum + file.size, 0) > 16 * MiB) throw new Error('本条消息的附件总量不能超过 16 MiB')
}

/** Share validation across the offline composer, submission endpoint and native runner. */
export function nativeAttachments(ai: Harness, files: readonly AttachmentBytes[]): NativeAttachment[] {
  nativeAttachmentSizes(files.map(file => ({ size: file.bytes.length })))
  let textBytes = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  return files.map(file => {
    const mime = imageMime(file.bytes)
    if (mime) return { ...file, kind: 'image', mime }
    if (starts(file.bytes, [37, 80, 68, 70, 45])) {
      if (ai === 'claude-code') return { ...file, kind: 'document', mime: 'application/pdf' }
      if (ai === 'dsh') return { ...file, kind: 'file' }
      throw new Error(`「${file.name}」是 PDF。请用 Claude Code 发送，或将页面转成图片。`)
    }
    if (file.bytes.length <= textLimit) {
      let text: string | undefined
      try { text = decoder.decode(file.bytes) } catch { /* Unsupported encoding. */ }
      if (text !== undefined && !/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) {
        if (ai === 'dsh' && textBytes + file.bytes.length > textLimit) return { ...file, kind: 'file' }
        textBytes += file.bytes.length
        if (textBytes > textLimit) throw new Error('一条消息的文本附件合计不能超过 128 KiB')
        return { ...file, kind: 'text', text }
      }
      if (ai === 'dsh') return { ...file, kind: 'file' }
      throw new Error(`「${file.name}」的格式暂不支持。可发送${nativeAttachmentTypes}${ai === 'claude-code' ? '，也支持 PDF' : ''}。`)
    }
    if (ai === 'dsh') return { ...file, kind: 'file' }
    throw new Error(`「${file.name}」超出文本附件上限（128 KiB），或属于不支持的文件格式。`)
  })
}

/** A handoff can carry several previously validated submissions, in delivery order. */
export function nativeAttachmentBatches(ai: 'codex' | 'claude-code', files: readonly AttachmentBytes[],
  previous?: readonly (readonly AttachmentBytes[])[]): Exclude<NativeAttachment, { kind: 'file' }>[]
export function nativeAttachmentBatches(ai: Harness, files: readonly AttachmentBytes[],
  previous?: readonly (readonly AttachmentBytes[])[]): NativeAttachment[]
export function nativeAttachmentBatches(ai: Harness, files: readonly AttachmentBytes[], previous?: readonly (readonly AttachmentBytes[])[]) {
  return [files, ...(previous ?? [])].flatMap(batch => nativeAttachments(ai, batch))
}
