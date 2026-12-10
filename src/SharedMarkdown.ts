import { useEffect, useState } from 'react'

type Renderer = typeof import('virtual:codeyun-lingnet-markdown')['default']
let shared: Renderer | undefined

export function useSharedMarkdown() {
  const [renderer, setRenderer] = useState(() => shared)
  useEffect(() => {
    if (shared !== undefined) { setRenderer(() => shared); return }
    let attached = true
    void import('virtual:codeyun-lingnet-markdown').then(({ default: component }) => {
      shared = component
      if (attached) setRenderer(() => component)
    }).catch(() => {
      shared = null
      if (attached) setRenderer(null)
    })
    return () => { attached = false }
  }, [])
  return renderer ?? shared
}
