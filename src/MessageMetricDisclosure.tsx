import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'

export function MessageMetricDisclosure({ label, name, children, disclosureRef, onReveal }: {
  label: ReactNode; name: string; children(): ReactNode; disclosureRef?: Ref<HTMLDetailsElement>; onReveal?(): void
}) {
  const [hovered, setHovered] = useState(false)
  const [pinned, setPinned] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const open = hovered || pinned
  useLayoutEffect(() => {
    const element = panel.current
    const parent = element?.parentElement
    if (!open || !element || !parent) return
    const scroller = parent.closest<HTMLElement>('.message-scroll, .dock-content')
    const place = () => {
      const area = scroller?.getBoundingClientRect()
      const anchor = parent.getBoundingClientRect()
      const top = Math.max(0, area?.top ?? 0)
      const bottom = Math.min(window.innerHeight, area?.bottom ?? window.innerHeight)
      const left = Math.max(0, area?.left ?? 0)
      const right = Math.min(window.innerWidth, area && scroller ? area.left + scroller.clientWidth : window.innerWidth)
      const above = anchor.top - top
      const below = bottom - anchor.bottom
      element.style.maxWidth = `${Math.max(0, Math.min(window.innerWidth - 28, right - left - 16))}px`
      const placeBelow = above < element.scrollHeight + 2 && below > above
      element.dataset.below = String(placeBelow)
      element.style.maxHeight = `${Math.max(0, placeBelow ? below : above)}px`
      element.style.left = `${Math.max(left + 8 - anchor.left, Math.min(0, right - 8 - anchor.left - element.offsetWidth))}px`
      element.style.visibility = anchor.bottom <= top || anchor.top >= bottom ? 'hidden' : ''
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(element)
    observer.observe(parent)
    if (scroller) observer.observe(scroller)
    scroller?.addEventListener('scroll', place, { passive: true })
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      scroller?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
    }
  }, [open])

  return <details ref={disclosureRef} className="message-usage" open={open} onPointerLeave={() => setHovered(false)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPinned(false) }}
    onKeyDown={event => {
      if (event.key === 'Escape' && open) { event.preventDefault(); setHovered(false); setPinned(false) }
    }}>
    <summary aria-label={name} onPointerEnter={event => {
      if (event.pointerType === 'mouse') { onReveal?.(); setHovered(true) }
    }} onClick={event => {
      event.preventDefault()
      if (pinned) setHovered(false)
      else onReveal?.()
      setPinned(!pinned)
    }}>{label}</summary>
    {open && <div ref={panel} className="message-usage-popover">{children()}</div>}
  </details>
}
