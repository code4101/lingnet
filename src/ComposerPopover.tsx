import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { placePopup } from './popover-placement.ts'

export function ComposerPopover({ label, title, trigger, icon, active, end, disabled, className, onOpen, children }: {
  label: string; title?: string; trigger: ReactNode; icon?: boolean; active?: boolean; end?: boolean; disabled?: boolean
  className?: string; onOpen?: () => void
  children(close: () => void): ReactNode
}) {
  const details = useRef<HTMLDetailsElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const element = details.current!
    function dismiss(event: PointerEvent) {
      if (element.open && event.target instanceof Node && !element.contains(event.target)) element.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])

  // 弹层相对触发按钮悬浮；靠近视口边缘时平移回来（一代 el-popover 的 top-end 语义）。
  useLayoutEffect(() => {
    if (!open) return
    const anchor = details.current?.querySelector('summary')
    const box = popover.current
    if (!anchor || !box) return
    function place() {
      if (!anchor || !box) return
      placePopup(anchor, box, end)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(box)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, end])

  function close() {
    const element = details.current!
    element.open = false
    element.querySelector('summary')?.focus()
  }

  return <details ref={details} name="composer-options" className={className ? `composer-options ${className}` : 'composer-options'}
    data-end={end || undefined} data-disabled={disabled || undefined}
    onToggle={event => { setOpen(event.currentTarget.open); if (event.currentTarget.open) onOpen?.() }}
    onBlur={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
    }} onKeyDown={event => {
      if (event.key !== 'Escape' || !event.currentTarget.open || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }}>
    <summary className={icon ? 'icon' : 'composer-choice'} aria-label={label} title={title ?? label}
      aria-disabled={disabled || undefined} data-active={active || undefined}
      onClick={event => { if (disabled) event.preventDefault() }}>{trigger}</summary>
    {open && <div ref={popover} className="composer-popover" role="group" aria-label={label}>{children(close)}</div>}
  </details>
}
