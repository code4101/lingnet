import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

/** 设置项旁的问号：鼠标悬停（稍作延迟）显示这一项的含义，键盘聚焦或手机点一下也能看；不占用排版位置。 */
export function HelpMark({ text }: { text: string }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const bubble = useRef<HTMLSpanElement>(null)
  useEffect(() => () => clearTimeout(timer.current), [])
  // 下方放不下（如对话框最后一项）就翻到上方，避免撑出滚动条或被裁切。
  useLayoutEffect(() => {
    const element = bubble.current
    if (!open || !element) { setUp(false); return }
    const bounds = (element.closest('dialog') ?? document.documentElement).getBoundingClientRect()
    const box = element.getBoundingClientRect()
    const mark = element.parentElement!.getBoundingClientRect()
    setUp(box.bottom > bounds.bottom - 4 && mark.top - box.height - 6 > bounds.top)
  }, [open])
  function show(delay = 0) {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(true), delay)
  }
  function hide() {
    clearTimeout(timer.current)
    setOpen(false)
  }
  return <span className="help-mark-wrap" onMouseEnter={() => show(150)} onMouseLeave={hide}>
    <button type="button" className="help-mark" aria-label="说明" aria-describedby={open ? id : undefined}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) show() }} onBlur={hide} onClick={() => show()}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        event.stopPropagation()
        hide()
      }}>?</button>
    {open && <span ref={bubble} id={id} role="tooltip" className="help-text" data-up={up || undefined}>{text}</span>}
  </span>
}
