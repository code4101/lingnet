import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { imageMime, nativeAttachmentSizes, type AttachmentBytes, type ImageMime } from '../src/attachments.ts'
import { ServiceError } from './service-error.ts'
import { bracketedPaste, terminalWrite, type TerminalWrite } from './terminal-delivery.ts'

export type TerminalImage = AttachmentBytes & { mime: ImageMime; digest: string }
const extensions: Record<ImageMime, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const digestOf = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

/** 终端里显示给人看的文件名：保留原名的可读部分，去掉路径和特殊字符。 */
function readableBase(name: string) {
  const base = name.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 60)
  return base || 'image'
}

export function terminalImages(files: readonly AttachmentBytes[]): TerminalImage[] {
  try { nativeAttachmentSizes(files.map(file => ({ size: file.bytes.length }))) }
  catch (error) { throw new ServiceError(422, (error as Error).message) }
  return files.map(file => {
    const mime = imageMime(file.bytes)
    if (!mime) throw new ServiceError(422, '终端附件须为 PNG、JPEG、WebP 或 GIF 图片')
    return { ...file, mime, digest: digestOf(file.bytes) }
  })
}

export function terminalImagePlan(text: string, files: readonly TerminalImage[], submit: boolean) {
  terminalWrite({ text, submit: true }, false)
  const parts: (string | TerminalImage)[] = []
  const used = new Set<number>()
  for (const piece of text.replace(/\r\n/g, '\n').split(/(\[Image #\d+\])/)) {
    if (!piece) continue
    const index = Number(piece.match(/^\[Image #(\d+)\]$/)?.[1]) - 1
    const image = files[index]
    if (image) {
      if (used.has(index)) throw new ServiceError(422, '每张终端图片只能引用一次')
      used.add(index)
      parts.push(image)
    } else parts.push(piece)
  }
  const compact: (string | TerminalImage)[] = []
  for (const part of parts) {
    const last = compact.at(-1)
    if (typeof part === 'string' && typeof last === 'string') compact[compact.length - 1] = last + part
    else compact.push(part)
  }
  compact.push(...files.filter((_, index) => !used.has(index)))
  const intent = JSON.stringify(compact.map(part => typeof part === 'string' ? part : { image: part.digest }))
  return { parts: compact, submit, intent }
}

/** Transport paths use readable names, generated locally and never supplied by an API caller. */
export class TerminalImageFiles {
  private readonly root: string

  constructor(workspace: string) {
    this.root = join(workspace, 'terminal-images')
  }

  async prepare(plan: ReturnType<typeof terminalImagePlan>): Promise<TerminalWrite> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (!(await lstat(this.root)).isDirectory()) throw new Error('终端图片目录无效')
    const directory = await realpath(this.root)
    if (/[\x00-\x1f\x7f]/.test(directory)) throw new Error('终端图片目录包含不支持的字符')
    const parts = await Promise.all(plan.parts.map(async part => bracketedPaste(
      typeof part === 'string' ? part : (await this.store(directory, part)).replace(/[ \\]/g, '\\$&'),
    )))
    return { parts, submit: plan.submit, intent: plan.intent }
  }

  private async store(directory: string, image: TerminalImage) {
    const base = readableBase(image.name)
    const extension = extensions[image.mime]
    for (let index = 1; index <= 999; index++) {
      const path = join(directory, `${base}${index === 1 ? '' : `-${index}`}.${extension}`)
      const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (existing) {
        if (!existing.isFile()) throw new Error('终端图片目录包含同名目录')
        // 同一张图片重复粘贴时复用原文件；同名但内容不同则换下一个编号。
        if (digestOf(await readFile(path)) !== image.digest) continue
        return path
      }
      const staging = join(directory, randomUUID() + '.tmp')
      try {
        await writeFile(staging, image.bytes, { flag: 'wx', mode: 0o600 })
        await link(staging, path).catch(error => { if (error.code !== 'EEXIST') throw error })
      } finally { await unlink(staging).catch(() => {}) }
      if (!(await lstat(path)).isFile() || digestOf(await readFile(path)) !== image.digest) continue
      return path
    }
    throw new Error('终端图片目录中同名文件过多')
  }
}
