import { useLayoutEffect, useRef } from 'react'

export function InlineName({ label, name, limit, finish }: {
  label: string; name: string; limit: number; finish(name?: string): void
}) {
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }, [])
  return <input ref={input} className="inline-name" aria-label={label} maxLength={limit} defaultValue={name}
    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    onBlur={event => finish(event.currentTarget.value.trim())} onKeyDown={event => {
      if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') finish()
      else event.currentTarget.blur()
    }} />
}
