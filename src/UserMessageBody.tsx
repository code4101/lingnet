import type { ReactNode } from 'react'
import { isInlineImageType } from './attachments.ts'
import type { Attachment, ChatMessage } from './domain.ts'
import { LocalImageLink } from './LocalImage.tsx'
import type { QuestionImageStyle } from './sidebar-preferences.ts'

const tag = /^\[Image #\d+\]$/

export type LooseQuestionImage = { key: string; index: number; label: string
  src: string; file?: Attachment; name: string; download?: string }

/** 与一代 splitPieces 一致：正文里第 k 个 `[Image #n]` 对应第 k 张图（不看标签里的数字），没被引用的图仍追加在后面。
 *  marker（默认）显示成一代的蓝色文本标识；inline 直接把图片展开在标识位置。 */
export function splitUserBody(item: Pick<ChatMessage, 'text' | 'images' | 'attachments'>,
  attachmentUrl: (file: Attachment, inline?: boolean) => string, imageStyle: QuestionImageStyle = 'marker') {
  const images = [
    ...(item.images ?? []).map(src => ({ src, file: undefined as Attachment | undefined,
      name: '图片', download: undefined as string | undefined })),
    ...(item.attachments ?? []).filter(file => isInlineImageType(file.type))
      .map(file => ({ src: attachmentUrl(file, true), file, name: file.name, download: attachmentUrl(file) })),
  ]
  let placed = 0
  const text: ReactNode[] | undefined = item.text ? item.text.split(/(\[Image #\d+\])/).map((part, index) => {
    if (!tag.test(part) || placed >= images.length) return part
    const image = images[placed++]!
    if (imageStyle === 'inline') return <LocalImageLink key={index} file={image.file} src={image.src}
      className="inline-image-tag" alt={part} name={image.name} download={image.download} />
    return <LocalImageLink key={index} file={image.file} src={image.src} className="image-tag" alt={part}
      name={image.name} download={image.download} previewOnHover>{part}</LocalImageLink>
  }) : undefined
  const imageBase = item.images?.length ?? 0
  const placedIds = new Set((item.attachments ?? []).filter(file => isInlineImageType(file.type))
    .filter((_, offset) => imageBase + offset < placed).map(file => file.id))
  // 正文没引用的图片按原有顺序接着编号；文本标识模式下它们同样只显示 [Image #n]，不展开图片。
  const looseImages: LooseQuestionImage[] = images.slice(placed).map((image, offset) => ({
    key: image.file?.id ?? image.src, index: placed + offset, label: `[Image #${placed + offset + 1}]`, ...image,
  }))
  return { text, placed, looseImages, shownAttachments: (item.attachments ?? []).filter(file => !placedIds.has(file.id)) }
}
