import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import { Paperclip, X } from 'lucide-react'
import { isQueuedImage } from './attachments.ts'
import { api } from './client.ts'
import type { Attachment } from './domain.ts'
import { ImagePreview } from './ImagePreview.tsx'
import { localAttachment } from './local-attachments.ts'

export function QueuedAttachment({ file, disabled, remove, removeLabel }: {
  file: Attachment | File | { name: string; previewUrl: string | undefined }
  disabled?: boolean; remove?(): void; removeLabel?: string
}) {
  const saved = 'id' in file ? file : undefined
  const name = file.name || '粘贴的图片'
  const download = saved && api.attachmentUrl(saved)
  // 自己刚发出的附件用本地文件预览，避免排队行里的“加载中”；别的设备发的仍取服务器地址。
  let preview: string | File | undefined
  if ('previewUrl' in file) preview = file.previewUrl
  else if (isQueuedImage(file)) preview = 'id' in file ? localAttachment(file) ?? api.attachmentUrl(file, true) : file
  return <span className={preview ? 'queued-attachment queued-image-only queued-image-card' : 'attachment queued-attachment'}
    title={name}>
    {!preview && <Paperclip size={12} aria-hidden="true" />}
    {preview ? <QueuedImage thumbnail source={preview} name={name} download={download} />
      : download ? <a className="queued-attachment-name" href={download}>{name}</a>
        : <span className="queued-attachment-name">{name}</span>}
    {remove && <button type="button" className="icon" disabled={disabled} aria-label={removeLabel ?? `移除附件 ${name}`}
      onClick={remove}><X size={13} /></button>}
  </span>
}

export function QueuedImage({ source, name, download, thumbnail = false }: {
  source: File | string; name: string; download?: string; thumbnail?: boolean
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [local, setLocal] = useState<string>()
  const [broken, setBroken] = useState(false)
  // 触摸点击前浏览器会先合成一个鼠标 pointerenter；记下浮层的打开方式，
  // 免得手指真正落到按钮上时把刚刚悬停打开的浮层又当成第二次点按关掉。
  const origin = useRef<'hover' | 'tap'>('hover')
  const close = useCallback(() => { origin.current = 'hover'; setAnchor(null) }, [])
  const id = useId()
  useEffect(() => {
    if (!thumbnail || typeof source === 'string') { setLocal(undefined); return }
    const address = URL.createObjectURL(source)
    setLocal(address)
    return () => URL.revokeObjectURL(address)
  }, [source, thumbnail])
  useEffect(() => { setBroken(false) }, [source])
  const src = typeof source === 'string' ? source : local
  const className = thumbnail ? 'queued-image-thumb' : 'queued-attachment-name queued-image-label'
  const content = thumbnail
    ? src && !broken ? <img src={src} alt={name} onError={() => setBroken(true)} />
      : <span className="queued-image-thumb-placeholder" aria-hidden="true" />
    : name
  const focusEvents = {
    'aria-label': `预览 ${name}`,
    'aria-describedby': anchor ? id : undefined,
    onPointerEnter(event: PointerEvent<HTMLElement>) {
      if (event.pointerType !== 'mouse') return
      origin.current = 'hover'
      setAnchor(event.currentTarget)
    },
    onPointerLeave(event: PointerEvent) { if (event.pointerType === 'mouse') close() },
    onBlur: close,
    onDoubleClick(event: MouseEvent) { event.stopPropagation() },
    onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !anchor) return
      event.preventDefault()
      event.stopPropagation()
      close()
    },
  }
  function show(event: MouseEvent<HTMLElement>) {
    event.stopPropagation()
    const trigger = event.currentTarget
    const mouse = 'pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'mouse'
    // 鼠标点击直接打开；触摸点按只在浮层本来就是点按打开时才关掉。
    if (mouse) {
      origin.current = 'hover'
      setAnchor(trigger)
      return
    }
    const open = origin.current === 'hover'
    origin.current = open ? 'tap' : 'hover'
    setAnchor(open ? trigger : null)
  }
  return <>
    {download ? <a {...focusEvents} href={download} role="button"
      className={className}
      onClick={event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        show(event)
      }}
      onKeyDown={event => {
        if (event.key === ' ') {
          event.preventDefault()
          const trigger = event.currentTarget
          setAnchor(previous => {
            origin.current = previous ? 'hover' : 'tap'
            return previous ? null : trigger
          })
        }
        focusEvents.onKeyDown(event)
      }}>{content}</a> : <button {...focusEvents} type="button"
      className={className} onClick={show}>{content}</button>}
    {anchor && <ImagePreview key={typeof source === 'string' ? source : undefined}
      id={id} source={source} name={name} anchor={anchor} close={close} />}
  </>
}
