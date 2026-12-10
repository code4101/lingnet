import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { placePopup } from './popover-placement.ts'

export interface ComposerSelectOption { value: string; label: string; disabled?: boolean }

// 弹层不放原生 select 手裡：系统列表不会按剩余空间翻到上方，靠近窗口底部时会被裁掉。
// 触发端不用原生 select：安卓点开的是系统单选弹窗，拦 touchstart 也拦不住；
// 这里一律用按钮 + 自绘列表，和供应、目录等下拉保持同一种形态。
export function ComposerSelect({ label, title, value, options, disabled, openOnMount, change, done }: {
  label: string; title?: string; value: string; options: readonly ComposerSelectOption[]
  disabled?: boolean; openOnMount?: boolean; change(value: string): void
  /** 选中任意选项后回调（值没变也会触发），供就地编辑退出编辑态。 */
  done?(): void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const current = options.find(option => option.value === value)

  // 就地编辑时双击已经表达了“打开”，挂载即展开列表，不再要求再点一次。
  useEffect(() => { if (openOnMount) setOpen(true) }, [openOnMount])

  // 与供应、附件等按钮同一套定位：优先向上，空间不足再翻到下方。
  useLayoutEffect(() => {
    if (!open) return
    const anchor = trigger.current
    const box = menu.current
    if (!anchor || !box) return
    function place() {
      if (!anchor || !box) return
      placePopup(anchor, box)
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
  }, [open])

  useEffect(() => {
    if (!open) return
    const anchor = trigger.current
    const box = menu.current
    function dismiss(event: PointerEvent) {
      if (!(event.target instanceof Node)) return
      if (anchor?.contains(event.target) || box?.contains(event.target)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  useEffect(() => {
    if (!open) return
    const box = menu.current
    const picked = box?.querySelector<HTMLElement>('[aria-selected="true"]:not(:disabled)')
    ;(picked ?? box?.querySelector<HTMLElement>('[role="option"]:not(:disabled)'))?.focus()
  }, [open])

  function close(focus = false) {
    setOpen(false)
    if (focus) trigger.current?.focus()
  }

  function toggle() {
    if (disabled) return
    setOpen(current => !current)
  }

  function choose(next: string) {
    if (next !== value) change(next)
    done?.()
    close(true)
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (disabled) return
    if (event.key === 'Escape') {
      if (!open) return
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (!open) {
      if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return
      // 键盘同样用自绘列表，避免原生弹层在底部被裁。
      event.preventDefault()
      setOpen(true)
      return
    }
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)') ?? [])]
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next = items.length ? (index + step + items.length) % items.length : 0
      items[next]?.focus()
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (index >= 0) items[index]?.click()
    } else if (event.key === 'Tab') {
      close()
    }
  }

  return <>
    <button ref={trigger} type="button" role="combobox" className="composer-select" aria-label={label} aria-haspopup="listbox"
      aria-expanded={open} title={title} data-value={value} disabled={disabled} onClick={toggle} onKeyDown={keyboard}>
      {current?.label ?? value}
    </button>
    {open && <div ref={menu} className="composer-popover" role="listbox" aria-label={label} onKeyDown={keyboard}>
      <div className="composer-select-menu">
        {options.map(option => {
          const picked = option.value === value
          return <button key={option.value} type="button" role="option" aria-selected={picked} disabled={option.disabled}
            data-value={option.value} className={picked ? 'picked' : undefined} onClick={() => choose(option.value)}>
            <span className="check" aria-hidden="true">{picked ? '✓' : ''}</span>{option.label}</button>
        })}
      </div>
    </div>}
  </>
}
