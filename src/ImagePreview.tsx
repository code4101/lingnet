import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/** 悬停预览统一走视口浮层：优先放在标签上方，上方放不下就翻到下方，
 * 再把左右夹在视口内，图片再大也不会被窗口边缘裁掉。 */
export function ImagePreview({ id, source, name, anchor, close }: {
  id: string; source: File | string; name: string; anchor: HTMLElement; close(): void
}) {
  const [local, setLocal] = useState<string>()
  const [load, setLoad] = useState<'loading' | 'ready' | 'error'>('loading')
  const popup = useRef<HTMLDivElement>(null)
  // 图片加载完成的那次提交要同步重新定位，不能等 ResizeObserver 的下一轮回调，
  // 否则首帧仍按“加载中”的小尺寸摆放，大图会先溢出窗口再跳回来。
  const place = useRef<() => void>(() => {})
  useEffect(() => {
    if (typeof source === 'string') return
    const address = URL.createObjectURL(source)
    setLocal(address)
    return () => URL.revokeObjectURL(address)
  }, [source])

  useLayoutEffect(() => {
    const panel = popup.current!
    function position() {
      const rect = anchor.getBoundingClientRect()
      const gap = 6
      const height = panel.offsetHeight
      const above = rect.top >= height + gap + 4
      const top = above ? rect.top - height - gap : rect.bottom + gap
      panel.style.left = Math.max(4, Math.min(rect.left, innerWidth - panel.offsetWidth - 4)) + 'px'
      panel.style.top = Math.max(4, Math.min(top, innerHeight - height - 4)) + 'px'
    }
    function outside(event: Event) {
      if (event.target instanceof Node && !anchor.contains(event.target)) close()
    }
    place.current = position
    position()
    const resize = new ResizeObserver(position)
    resize.observe(panel)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      resize.disconnect()
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [anchor, close])

  // 图片从 hidden 变为可见时同步定一次位。
  useLayoutEffect(() => { place.current() }, [load])

  const src = typeof source === 'string' ? source : local
  return createPortal(<div ref={popup} className="queued-image-preview" id={id} role="tooltip">
    {load !== 'ready' && <span>{load === 'error' ? '无法加载图片' : '加载中…'}</span>}
    {src && <img src={src} alt={name} hidden={load !== 'ready'} onLoad={() => setLoad('ready')} onError={() => setLoad('error')} />}
  </div>, document.body)
}
