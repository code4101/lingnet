import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import type { FocusEvent, KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { ImageOff } from 'lucide-react'
import type { Attachment } from './domain.ts'
import { ImagePreview } from './ImagePreview.tsx'
import { localAttachment } from './local-attachments.ts'

/** 同一浏览器刚发出的图片直接用自己的 File 渲染；换设备或刷新后缓存为空才回源服务器。 */
export function useLocalImageUrl(file: Attachment | undefined, fallback: string) {
  const local = file && localAttachment(file)
  const url = useMemo(() => local ? URL.createObjectURL(local) : undefined, [local])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  return url ?? fallback
}

const retryDelays = [700, 1500, 3000]
let lastHostReconnect = 0

/** 图片请求不经过 API 客户端；宿主登录衔接失效时它同样会拿到 401，重试几次后再请宿主续接。 */
function requestHostReconnect() {
  if (typeof window === 'undefined' || window.parent === window || Date.now() - lastHostReconnect < 2000) return
  lastHostReconnect = Date.now()
  window.parent.postMessage({ type: 'lingnet:reconnect-request' }, window.location.origin)
}

function retryUrl(url: string, attempt: number) {
  if (!attempt || url.startsWith('blob:') || url.startsWith('data:')) return url
  return url + (url.includes('?') ? '&' : '?') + 'retry=' + attempt
}

/**
 * 附件图片：宿主会话过期或短暂断网时 img 会失败且不会自己重试，这里按退避重试几次；
 * 仍未成功就换成单行文件名卡片，不把 alt 文字塞进 64px 缩略图里折行。
 */
export function LocalImageLink({ file, src, className, alt, title, name, download, children, previewOnHover }: {
  file?: Attachment; src: string; className: string; alt: string; title?: string
  name?: string; download?: string; children?: ReactNode
  /** [Image #n] 文本标识：悬停或键盘聚焦时用视口浮层预览原图，避免预览被窗口边缘裁掉。 */
  previewOnHover?: boolean
}) {
  const base = useLocalImageUrl(file, src)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const previewId = useId()
  const retry = useCallback(() => { setFailed(false); setAttempt(value => value + 1) }, [])
  useEffect(() => {
    if (!failed) return
    if (attempt >= retryDelays.length) { requestHostReconnect(); return }
    const timer = window.setTimeout(retry, retryDelays[attempt])
    return () => window.clearTimeout(timer)
  }, [attempt, failed, retry])
  useEffect(() => {
    const restore = () => { setFailed(false); setAttempt(value => value + 1) }
    window.addEventListener('lingnet:host-restored', restore)
    window.addEventListener('online', restore)
    return () => {
      window.removeEventListener('lingnet:host-restored', restore)
      window.removeEventListener('online', restore)
    }
  }, [])
  const url = retryUrl(base, attempt)
  const filename = name || alt
  const hover = previewOnHover && !failed ? {
    'aria-describedby': anchor ? previewId : undefined,
    onPointerEnter(event: PointerEvent<HTMLElement>) { if (event.pointerType === 'mouse') setAnchor(event.currentTarget) },
    onPointerLeave(event: PointerEvent<HTMLElement>) { if (event.pointerType === 'mouse') setAnchor(null) },
    onFocus(event: FocusEvent<HTMLElement>) { if (event.currentTarget.matches(':focus-visible')) setAnchor(event.currentTarget) },
    onBlur() { setAnchor(null) },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== 'Escape' || !anchor) return
      event.preventDefault()
      event.stopPropagation()
      setAnchor(null)
    },
  } : {}
  return <>
    <a className={`${className}${failed ? ' image-fallback' : ''}`} href={url} data-message-image {...hover}
      title={failed ? `${filename}：暂时无法加载，点击重试` : title} target="_blank" rel="noreferrer"
      aria-label={failed ? `${filename}，暂时无法加载，点击重试` : undefined}
      onClick={failed ? event => { event.preventDefault(); retry() } : () => setAnchor(null)}>
      {failed && <><ImageOff size={14} aria-hidden="true" /><span className="image-fallback-name">{filename}</span></>}
      {!failed && children}
      {/* 失败时保留一个不可见的 img：token 估算仍能按原顺序读到“尺寸不可读”，重试成功也能直接回填。 */}
      <img className={failed ? 'image-fallback-probe' : undefined} src={url} alt={failed ? '' : alt}
        data-image-name={name} data-image-download={download} loading={failed ? 'eager' : 'lazy'}
        aria-hidden={failed || undefined} onLoad={() => setFailed(false)} onError={() => { setFailed(true); setAnchor(null) }} />
    </a>
    {anchor && previewOnHover && !failed && <ImagePreview id={previewId} source={url} name={filename} anchor={anchor} close={() => setAnchor(null)} />}
  </>
}
