import { createHash } from 'node:crypto'
import { ServiceError } from './service-error.ts'

export const legacyTerminalImageTag = /^\[Image #[1-9]\d*\]$/

export function legacyTerminalDigest(text: unknown, steer: unknown, attachments: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify([text, steer, attachments.map(value => {
    const file = value as Record<string, unknown> | null
    return [file?.path, file?.name, file?.size, file?.media_type, file?.tag]
  })])).digest('hex')
}

/** Translate legacy image labels without treating a literal label as an attachment. */
export function legacyTerminalImageText(text: string, files: readonly { tag: string }[]) {
  const invalid = () => new ServiceError(422, '旧终端图片标记无法核对')
  const tags = new Map(files.map((file, index) => [file.tag, `[Image #${index + 1}]`]))
  if (tags.size !== files.length || files.some(file => !legacyTerminalImageTag.test(file.tag) || !text.includes(file.tag))) throw invalid()
  return text.replace(/\[Image #(\d+)\]/g, (tag, index: string) => {
    const mapped = tags.get(tag)
    if (mapped) return mapped
    if (Number(index) >= 1 && Number(index) <= files.length) throw invalid()
    return tag
  })
}
