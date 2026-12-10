import { ChevronRight } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface MessageMenuTarget { id: string; x: number; y: number; trigger: HTMLElement; anchor?: boolean }

function moveFocus(event: KeyboardEvent<HTMLElement>, selector = 'button:not(:disabled)') {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return false
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(selector)]
  if (!buttons.length) return false
  event.preventDefault()
  const active = buttons.indexOf(event.target as HTMLButtonElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    (active + buttons.length + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length
  buttons[next]?.focus({ preventScroll: true })
  return true
}

export function MessageMenuSubmenu({ label, icon, children, disabled, title }: {
  label: string; icon?: ReactNode; disabled?: boolean; title?: string; children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open) return
    const element = panel.current
    const button = trigger.current
    if (!element || !button) return
    const place = () => {
      const rect = button.getBoundingClientRect()
      const right = rect.right + element.offsetWidth + 4 <= innerWidth
      element.style.left = Math.max(4, right ? rect.right : rect.left - element.offsetWidth) + 'px'
      element.style.top = Math.max(4, Math.min(rect.top - 4, innerHeight - element.offsetHeight - 4)) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(element)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [open])

  function closeAndFocus() {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  function openAndFocus() {
    setOpen(true)
    requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      ?.focus({ preventScroll: true }))
  }

  return <div className="menu-submenu" onPointerEnter={() => setOpen(true)} onPointerLeave={() => setOpen(false)}>
    <button ref={trigger} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open}
      disabled={disabled} title={title} onClick={openAndFocus} onKeyDown={event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault(); event.stopPropagation(); openAndFocus()
        } else if (event.key === 'ArrowLeft' || open && event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation(); closeAndFocus()
        }
      }}>
      {icon}{label}<ChevronRight className="menu-submenu-arrow" size={14} aria-hidden="true" />
    </button>
    {open && <div ref={panel} className="context menu-submenu-panel" role="menu" aria-label={label}
      onKeyDown={event => {
        if (event.key === 'Tab') return
        if (event.key === 'Escape' || event.key === 'ArrowLeft') {
          event.preventDefault(); event.stopPropagation(); closeAndFocus(); return
        }
        if (moveFocus(event)) event.stopPropagation()
      }}>
      {children}
    </div>}
  </div>
}

export function MessageActionMenu({ target, close, label = '消息操作', portal, children }: {
  target: MessageMenuTarget; close(): void; label?: string; portal?: HTMLElement | null
  children(invoke: (action: () => void) => void): ReactNode
}) {
  const menu = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = menu.current!
    const position = () => {
      const rect = target.anchor ? target.trigger.getBoundingClientRect() : undefined
      element.style.left = Math.max(4, Math.min(rect?.left ?? target.x, innerWidth - element.offsetWidth - 4)) + 'px'
      element.style.top = Math.max(4, Math.min(rect ? rect.bottom + 4 : target.y, innerHeight - element.offsetHeight - 4)) + 'px'
    }
    position()
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const layout = new ResizeObserver(position)
    layout.observe(element)
    function outside(event: Event) {
      if (event.target instanceof Node && !element.contains(event.target)) close()
    }
    function scrolled(event: Event) {
      const container = event.target
      if (!(container instanceof Node) || !container.contains(target.trigger)) return
      if (!target.anchor) { close(); return }
      const rect = target.trigger.getBoundingClientRect()
      const bounds = container instanceof HTMLElement ? container.getBoundingClientRect() : { top: 0, right: innerWidth, bottom: innerHeight, left: 0 }
      if (rect.right <= bounds.left || rect.bottom <= bounds.top || rect.left >= bounds.right || rect.top >= bounds.bottom) close()
      else position()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('scroll', scrolled, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('scroll', scrolled, true)
      window.removeEventListener('resize', close)
      layout.disconnect()
    }
  }, [close, target])

  function dismiss(action?: () => void) {
    const selection = window.getSelection()
    if (action && selection?.anchorNode && target.trigger.contains(selection.anchorNode)) selection.removeAllRanges()
    close()
    target.trigger.focus({ preventScroll: true })
    action?.()
  }

  return createPortal(<div ref={menu} className="context message-menu" role="menu" aria-label={label}
    onContextMenu={event => event.preventDefault()} onKeyDown={event => {
      event.stopPropagation()
      if (event.key === 'Tab') { close(); return }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); return }
      moveFocus(event)
    }}>
    {children(dismiss)}
  </div>, portal ?? document.body)
}
