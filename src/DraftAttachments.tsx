import { useEffect, useState } from 'react'
import { Paperclip, X } from 'lucide-react'
import { MessageImages, type MessageImageTarget } from './MessageImages.tsx'

type Image = MessageImageTarget['images'][number]

/** Object URLs only belong to the mounted composer. The draft store owns the original Files. */
export function DraftAttachments({ files, terminal = false, active = true, disabled = false, inlineImages, numbered = false, referenced, annotate, remove }: {
  files: File[]
  terminal?: boolean
  active?: boolean
  disabled?: boolean
  inlineImages?: number[]
  /** 聊天输入框：每张图片都标 [Image #n]（按图片顺序），与一代一致；终端面板只标正文里引用的。 */
  numbered?: boolean
  /** 正文里已经内嵌的图片编号；这些图片不再重复显示标识卡片。 */
  referenced?: number[]
  /** 提问草稿里的图片可以在发送前标注，保存成新的图片。 */
  annotate?(index: number): void
  remove?(index: number): void
}) {
  const [previews, setPreviews] = useState<{ files: File[]; images: Map<number, Image> }>()
  const [gallery, setGallery] = useState<{ files: File[]; target: MessageImageTarget }>()
  useEffect(() => {
    const images = new Map<number, Image>()
    files.forEach((file, index) => {
      if (!file.type.startsWith('image/')) return
      const src = URL.createObjectURL(file)
      images.set(index, { src, address: src, name: file.name || '粘贴的图片' })
    })
    setPreviews({ files, images })
    return () => images.forEach(image => URL.revokeObjectURL(image.src))
  }, [files])
  useEffect(() => {
    if (gallery && (!active || gallery.files !== files)) setGallery(undefined)
  }, [active, files, gallery])

  if (!files.length) return null
  const images = previews?.files === files ? previews.images : undefined
  return <>
    <ul className={terminal ? 'files terminal-draft-attachments' : 'files'} aria-label={terminal ? '已选终端图片' : '草稿附件'}>
      {files.map((file, index) => {
        const image = images?.get(index)
        const name = file.name || '粘贴的图片'
        const isImage = file.type.startsWith('image/')
        // 对齐一代：图片只按正文顺序编号，不把粘贴图片的哈希文件名当标签展示。
        const number = numbered && isImage ? files.slice(0, index + 1).filter(item => item.type.startsWith('image/')).length : undefined
        const tag = number === undefined ? undefined : `[Image #${number}]`
        // 正文里已内嵌标识时卡片只留缩略图，编号不再重复出现。
        const shownTag = tag && !referenced?.includes(number!) ? tag : undefined
        const label = tag ?? name
        return <li className="attachment draft-attachment" key={index}>
          {image && images ? <button type="button" disabled={disabled}
            className={annotate ? 'draft-attachment-preview is-editable' : 'draft-attachment-preview'}
            aria-label={annotate ? `标注图片 ${label}` : '查看原图'}
            onClick={event => {
              if (!active) return
              // 提问图片点开就是编辑模式，不再单独放一支铅笔按钮。
              if (annotate) { annotate(index); return }
              setGallery({ files, target: { images: [...images.values()], index: [...images.keys()].indexOf(index),
                trigger: event.currentTarget } })
            }}><img src={image.src} alt={name} onError={() => {
              setPreviews(current => {
                if (current?.images.get(index)?.src !== image.src) return current
                const remaining = new Map(current.images)
                remaining.delete(index)
                return { ...current, images: remaining }
              })
            }} /></button> : <span className="draft-attachment-name">
              {shownTag ?? <><Paperclip size={13} aria-hidden="true" /> {name}</>}</span>}
          {shownTag && image && <span className="draft-attachment-tag">{shownTag}</span>}
          {!tag && inlineImages?.includes(index + 1) && <span>[Image #{index + 1}]</span>}
          {remove && <button type="button" className="icon" disabled={disabled}
            aria-label={`移除${terminal ? '图片' : ''} ${label}`} title="移除附件"
            onClick={() => remove(index)}><X size={13} /></button>}
        </li>
      })}
    </ul>
    {active && gallery?.files === files &&
      <MessageImages target={gallery.target} draft close={() => setGallery(undefined)} />}
  </>
}
