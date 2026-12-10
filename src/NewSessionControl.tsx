import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Plus } from 'lucide-react'
import { harnesses, harnessLabel, type Harness } from './domain.ts'

const abbreviations: Record<Harness, string> = { codex: 'CX', 'claude-code': 'CC', dsh: 'DS' }

export function NewSessionControl({ group, choice, available, saving, select, create }: {
  group: string; choice?: Harness; available: readonly Harness[]; saving?: boolean
  select(ai: Harness): void; create(ai: Harness): void
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [opening, show] = useState<'first' | 'last'>()
  const label = `${group} 新会话类型`

  function close() {
    show(undefined)
    trigger.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const anchor = trigger.current
    const surface = menu.current
    if (!opening || !anchor || !surface) return
    const position = () => {
      const rect = anchor.getBoundingClientRect()
      const x = Math.max(4, Math.min(innerWidth - surface.offsetWidth - 4, rect.right - surface.offsetWidth))
      const y = rect.bottom + surface.offsetHeight + 8 <= innerHeight ? rect.bottom + 4
        : Math.max(4, rect.top - surface.offsetHeight - 4)
      surface.style.left = `${x}px`
      surface.style.top = `${y}px`
    }
    position()
    const items = surface.querySelectorAll<HTMLButtonElement>('button:enabled')
    const focusTarget = items[opening === 'last' ? items.length - 1 : 0] ?? surface
    focusTarget.focus({ preventScroll: true })
    function outside(event: Event) {
      if (event.target instanceof Node && !surface!.contains(event.target) && !anchor!.parentElement?.contains(event.target)) show(undefined)
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => !entry.isIntersecting)) show(undefined)
    })
    observer.observe(anchor)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('scroll', position, true)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('scroll', position, true)
      window.removeEventListener('resize', position)
    }
  }, [opening])

  function handleMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation() }
      close()
      return
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
    if (!items.length) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (current + items.length + (event.key === 'ArrowUp' ? -1 : 1)) % items.length
    items[index]?.focus({ preventScroll: true })
  }

  return <span className="new-session" data-harness={choice} onContextMenu={event => {
    event.preventDefault()
    event.stopPropagation()
    if (!saving) show('first')
  }}>
    <button type="button" className="icon new-session-create" disabled={!choice} aria-label={`新建 ${group} 会话`}
      title={choice ? `新建 ${harnessLabel[choice]} 会话；右侧箭头切换类型` : '暂无可用的会话类型'} onClick={() => {
        if (choice) { show(undefined); create(choice) }
      }}><Plus size={13} /><span aria-hidden="true">{choice ? abbreviations[choice] : '新建'}</span></button>
    <button type="button" ref={trigger} className="icon new-session-arrow" aria-label={label} title="选择新会话类型（也可右键）"
      aria-disabled={saving || undefined}
      aria-haspopup="menu" aria-expanded={!!opening} aria-controls={opening ? id : undefined}
      onClick={() => { if (!saving) show(opening ? undefined : 'first') }} onKeyDown={event => {
        if (saving) return
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        show(event.key === 'ArrowUp' ? 'last' : 'first')
      }}><ChevronDown size={13} /></button>
    {opening && createPortal(<div ref={menu} className="context new-session-menu" role="menu" id={id} aria-label={label}
      tabIndex={-1} onKeyDown={handleMenuKey}>
      {harnesses.map(ai => <button type="button" role="menuitemradio" key={ai} data-harness={ai} aria-checked={ai === choice}
        disabled={!available.includes(ai)} tabIndex={-1} onClick={() => { select(ai); close() }}>
        <span aria-hidden="true">{ai === choice ? '✓' : ''}</span>{harnessLabel[ai]}
      </button>)}
    </div>, document.body)}
  </span>
}
