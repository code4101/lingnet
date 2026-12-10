declare module 'virtual:codeyun-lingnet-dock-resource' {
  import type { ComponentType } from 'react'
  export type DockedResourceProps = {
    session: { ai: 'codex' | 'claude-code'; id: string; owner: string }
    resource: 'skills' | 'instructions' | 'memory'
    visible: boolean
    active: boolean
    detailTarget: HTMLElement | null
    outlineTarget: HTMLElement | null
    registerLeave(handler?: () => boolean): void
  }
  const load: (() => Promise<{ default: ComponentType<DockedResourceProps> }>) | null
  export default load
}
