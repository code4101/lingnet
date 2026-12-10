import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Download, Maximize, RotateCcw, RotateCw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { createLongPress } from './long-press.ts'
import { MessageActionMenu, type MessageMenuTarget } from './MessageActionMenu.tsx'

interface MessageImage { src: string; name: string; address: string; download?: string }
export interface MessageImageTarget { images: MessageImage[]; index: number; trigger: HTMLElement }

function imageSource(image: HTMLImageElement, index: number): MessageImage | undefined {
  if (image.closest('.lingnet-note-diagram')) return
  const src = image.currentSrc || image.getAttribute('src')
  if (!src) return
  try {
    const url = new URL(src, location.href)
    if (!['http:', 'https:', 'blob:'].includes(url.protocol) && !url.href.startsWith('data:image/')) return
    const local = image.dataset.imagePath
    const tail = local?.split(/[\\/]/).at(-1) ?? (url.protocol.startsWith('http') ? decodeURIComponent(url.pathname.split('/').at(-1) ?? '') : '')
    const alt = image.getAttribute('alt') ?? ''
    const name = image.dataset.imageName || (tail.includes('.') ? tail : '') || alt || `image-${index + 1}`
    const download = image.dataset.imageDownload
    return { src: url.href, name, address: local || url.href, download }
  } catch { /* Ignore an image with a malformed URL. */ }
}

export function messageImageTarget(target: EventTarget | null, keyboard = false): MessageImageTarget | undefined {
  if (!(target instanceof Element)) return
  const label = target.closest('a.image-tag')
  const image = target instanceof HTMLImageElement ? target : label ? label.querySelector('img') : keyboard && target.matches('[data-message-image]')
    ? target.querySelector('img') : null
  if (!image || !image.closest('.message-content')) return
  const article = image.closest<HTMLElement>('article.message')
  if (!article) return
  const rows = [...article.querySelectorAll<HTMLImageElement>('.message-content img')].flatMap((element, index) => {
    const source = imageSource(element, index)
    return source ? [{ element, source }] : []
  })
  const index = rows.findIndex(row => row.element === image)
  if (index >= 0) return { images: rows.map(row => row.source), index,
    trigger: image.closest<HTMLElement>('a,button,[tabindex]') ?? article }
}

function fetchImage(src: string) {
  return fetch(src, { referrerPolicy: 'no-referrer' }).then(response => {
    if (!response.ok) throw new Error(`读取图片失败（${response.status}）`)
    return response.blob()
  })
}

async function pngForClipboard(src: string) {
  const blob = await fetchImage(src)
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法转换图片')
    context.drawImage(bitmap, 0, 0)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      result => result ? resolve(result) : reject(new Error('无法转换图片')), 'image/png'))
  } finally { bitmap.close() }
}

function saveImage(url: string, name: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noreferrer'
  link.click()
}

const centered = { x: 0, y: 0 }

export function MessageImages({ target, initialMenu, draft = false, close }: {
  target: MessageImageTarget; initialMenu?: MessageMenuTarget; draft?: boolean; close(): void
}) {
  const gallery = !initialMenu
  const [index, setIndex] = useState(target.index)
  const [menu, setMenu] = useState(initialMenu)
  const [zoom, setZoom] = useState(1)
  const [angle, setAngle] = useState(0)
  const [pan, setPan] = useState(centered)
  const [natural, setNatural] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean; original?: string }>()
  const [copying, setCopying] = useState(false)
  const modal = useRef<HTMLDialogElement>(null)
  const drag = useRef<{ x: number; y: number; id: number; pan: typeof centered }>(null)
  const backdrop = useRef(false)
  const moved = useRef(false)
  const [press] = useState(createLongPress)
  const closeMenu = useCallback(() => setMenu(undefined), [])
  const image = target.images[index]!

  useEffect(() => {
    if (!status) return
    const timer = window.setTimeout(() => setStatus(undefined), status.error ? 10_000 : 3500)
    return () => window.clearTimeout(timer)
  }, [status])

  function scale(delta: number) {
    setZoom(value => draft ? Math.min(5, Math.max(.2, Math.round((value + delta * .2) * 10) / 10))
      : Math.min(7, Math.max(.2, value * 1.2 ** delta)))
  }
  function reset() { setZoom(1); setPan(centered); setAngle(0) }
  function step(delta: number) {
    setIndex(value => (value + delta + target.images.length) % target.images.length)
    setStatus(undefined)
    reset()
  }
  function toggleNatural() { setNatural(value => !value); reset() }

  useLayoutEffect(() => {
    const dialog = modal.current
    if (!dialog) return
    dialog.showModal()
    dialog.focus({ preventScroll: true })
    function wheel(event: WheelEvent) {
      if (!(event.target instanceof Element) || !event.target.closest('.message-gallery-stage') || !event.deltaY) return
      event.preventDefault()
      scale(-Math.sign(event.deltaY))
    }
    dialog.addEventListener('wheel', wheel, { passive: false })
    return () => {
      press.cancel()
      dialog.removeEventListener('wheel', wheel)
      dialog.close()
      if (target.trigger.isConnected) target.trigger.focus({ preventScroll: true })
    }
  }, [draft, press, target])

  async function copy(pixels: boolean) {
    if (copying) return
    setCopying(true)
    try {
      if (pixels) {
        if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('当前浏览器不支持复制图片')
        // Give the browser the promise during the user's click, before image bytes arrive.
        const png = pngForClipboard(image.src)
        void png.catch(() => {})
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      } else {
        if (!navigator.clipboard?.writeText) throw new Error('当前浏览器不支持复制图片地址')
        await navigator.clipboard.writeText(image.address)
      }
      setStatus({ text: pixels ? '已复制图片，可直接粘贴' : '已复制图片地址' })
    } catch (error) { setStatus({ text: error instanceof Error ? error.message : '复制失败', error: true }) }
    finally { setCopying(false) }
  }
  async function download() {
    if (image.download) { saveImage(image.download, image.name); return }
    try {
      const blob = await fetchImage(image.src)
      const href = URL.createObjectURL(blob)
      const suffix = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/.exec(blob.type)?.[1]?.replace('svg+xml', 'svg')
      saveImage(href, !suffix || /\.[a-z0-9]{2,8}$/i.test(image.name) ? image.name : `${image.name}.${suffix}`)
      window.setTimeout(() => URL.revokeObjectURL(href), 30_000)
    } catch {
      setStatus({ text: '无法直接下载此图片', error: true, original: /^https?:/.test(image.src) ? image.src : undefined })
    }
  }

  const options = menu && <MessageActionMenu target={menu} close={closeMenu} label="图片操作" portal={modal.current}>{invoke => <>
    <button type="button" role="menuitem" disabled={copying} onClick={() => invoke(() => void copy(true))}>复制图片</button>
    <button type="button" role="menuitem" onClick={() => invoke(() => void copy(false))}>复制图片地址</button>
    <button type="button" role="menuitem" onClick={() => invoke(() => void download())}>下载图片</button>
  </>}</MessageActionMenu>
  const notice = status && <div className="message-image-status" role={status.error ? 'alert' : 'status'}>
    {status.text}{status.original && <a href={status.original} target="_blank" rel="noreferrer">打开原图</a>}
    <button type="button" className="icon" aria-label="关闭图片提示" onClick={() => setStatus(undefined)}><X size={15} /></button>
  </div>
  if (!gallery) return <>{options}{notice}</>

  const hasPages = target.images.length > 1
  const arrows = hasPages && <>
    <button type="button" className="message-gallery-prev" aria-label="上一张" onClick={() => step(-1)}><ChevronLeft size={27} /></button>
    <button type="button" className="message-gallery-next" aria-label="下一张" onClick={() => step(1)}><ChevronRight size={27} /></button>
  </>
  return <dialog ref={modal} className={draft ? 'message-gallery draft-gallery' : 'message-gallery'}
    aria-label={draft ? '草稿原图' : '消息原图'} tabIndex={-1} data-natural={natural || undefined}
    onCancel={event => { event.preventDefault(); if (menu) closeMenu(); else close() }}
    onKeyDownCapture={event => {
      if (event.key !== 'Escape' || !menu) return
      event.preventDefault(); event.stopPropagation()
      closeMenu()
      modal.current?.focus({ preventScroll: true })
    }} onKeyDown={event => {
      if (event.defaultPrevented) return
      if (event.key === 'ArrowLeft') step(-1)
      else if (event.key === 'ArrowRight') step(1)
      else if (event.key === '+' || event.key === '=' || !draft && event.key === 'ArrowUp') scale(1)
      else if (event.key === '-' || !draft && event.key === 'ArrowDown') scale(-1)
      else if (event.key === '0') reset()
      else if (!draft && event.key === ' ' && !(event.target instanceof HTMLButtonElement)) toggleNatural()
      else return
      event.preventDefault()
    }}>
    <header className="message-gallery-top">
      {(draft || hasPages) && <span aria-live="polite">{index + 1} / {target.images.length}</span>}
      {!draft && <button type="button" aria-label="下载图片" title="下载图片" onClick={() => void download()}><Download size={20} /></button>}
      <button type="button" aria-label="关闭原图" title="关闭原图" onClick={close}><X size={22} /></button>
    </header>
    <div className="message-gallery-stage"
      onClick={event => { if (event.target === event.currentTarget && backdrop.current && !moved.current) close() }}
      onPointerDown={event => {
        backdrop.current = event.target === event.currentTarget
        moved.current = false
        if (!event.isPrimary || event.button !== 0 || (draft ? zoom <= 1 : !(event.target instanceof HTMLImageElement))) return
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, pan }
        event.currentTarget.setPointerCapture(event.pointerId)
      }} onPointerMove={event => {
        const start = drag.current
        if (start?.id !== event.pointerId) return
        const x = event.clientX - start.x, y = event.clientY - start.y
        if (Math.abs(x) + Math.abs(y) > 3) moved.current = true
        if (moved.current) setPan({ x: start.pan.x + x, y: start.pan.y + y })
      }} onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }}
      onTouchStart={event => { if (!draft && event.target instanceof HTMLImageElement) press.touchStart(event.nativeEvent) }}
      onTouchMove={event => press.touchMove(event.nativeEvent)} onTouchEnd={press.cancel} onTouchCancel={press.cancel}
      onContextMenuCapture={event => { if (event.nativeEvent.isTrusted) press.cancel() }} onClickCapture={press.click}>
      <img key={index} src={image.src} alt={image.name} draggable={false} data-pannable={!draft || zoom > 1}
        style={{ transform: `translate(${pan.x}px, ${pan.y}px) rotate(${angle}deg) scale(${zoom})` }}
        onContextMenu={draft ? undefined : event => {
          event.preventDefault(); event.stopPropagation()
          setMenu({ id: image.src, x: event.clientX, y: event.clientY, trigger: modal.current! })
        }} />
    </div>
    {!draft && arrows}
    <footer className="message-gallery-controls">
      {draft && arrows}
      <button type="button" aria-label="缩小" title="缩小" onClick={() => scale(-1)}><ZoomOut size={20} /></button>
      <button type="button" aria-label="放大" title="放大" onClick={() => scale(1)}><ZoomIn size={20} /></button>
      {draft ? <button type="button" className="draft-gallery-reset" aria-label="复位缩放与旋转" onClick={reset}>{Math.round(zoom * 100)}%</button>
        : <button type="button" aria-label={natural ? '适应窗口' : '按原始大小查看'} aria-pressed={natural} onClick={toggleNatural}><Maximize size={20} /></button>}
      <button type="button" aria-label="逆时针旋转" title="逆时针旋转" onClick={() => setAngle(value => value - 90)}><RotateCcw size={20} /></button>
      <button type="button" aria-label="顺时针旋转" title="顺时针旋转" onClick={() => setAngle(value => value + 90)}><RotateCw size={20} /></button>
      {!draft && <button type="button" aria-label="复制图片" title="复制图片" disabled={copying} onClick={() => void copy(true)}><Copy size={20} /></button>}
    </footer>
    {options}{notice}
  </dialog>
}
