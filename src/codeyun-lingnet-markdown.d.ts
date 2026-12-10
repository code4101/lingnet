declare module 'virtual:codeyun-lingnet-markdown' {
  import type { Root } from 'mdast'
  import type { ComponentType, ReactNode } from 'react'
  export type MarkdownResource = { url?: string; title?: string } & ({ kind: 'link' } | { kind: 'image'; alt?: string })
  export interface MarkdownResourcePolicy {
    prepareMarkdown?(tree: Root): void
    resolve(url: string, kind: MarkdownResource['kind']): { url?: string; external?: boolean; widget?: boolean } | undefined
    render(resource: MarkdownResource, insideLink: boolean): ReactNode
  }
  const MarkdownContent: ComponentType<{ text: string; live?: boolean; resourcePolicy?: MarkdownResourcePolicy }> | null
  export default MarkdownContent
}
