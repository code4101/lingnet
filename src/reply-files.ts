import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const legacyRoot = /^\/(?:Users|tmp|private|Volumes|home|var\/folders|opt|mnt)\//i
const parser = unified().use(remarkParse).use(remarkGfm)

export function replyFilePath(value: string, roots: readonly string[], inline = false) {
  let path = value.trim()
  const fileUrl = /^file:\/\//i.test(path)
  if (fileUrl) path = path.slice(7).replace(/^\/(?=[a-z]:[\\/])/i, '')
  if (!inline) path = path.split(/[?#]/, 1)[0]!
  try { path = decodeURIComponent(path) } catch { return undefined }
  if (!path || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path) || /^[\\/]{2}/.test(path)) return undefined
  if (!fileUrl && path.startsWith('~/') || /^[a-z]:[\\/]/i.test(path) || path.startsWith('/') && (fileUrl || legacyRoot.test(path) ||
    roots.some(root => root.startsWith('/') && path.startsWith(root === '/' ? root : root.replace(/\/+$/, '') + '/')))) return path
}

type SyntaxNode = { type: string; value?: string; url?: string; identifier?: string; children?: SyntaxNode[] }

export function linkReplyCode(root: SyntaxNode, roots: readonly string[]) {
  function visit(node: SyntaxNode) {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    node.children = node.children.map(child => {
      if (child.type === 'inlineCode' && child.value && /\.[a-z0-9]{1,8}$/i.test(child.value.trim())) {
        const path = replyFilePath(child.value, roots, true)
        if (path) return { type: 'link', url: (path.startsWith('~/') ? '' : 'file://') +
          encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F'), children: [child] }
      }
      visit(child)
      return child
    })
  }
  visit(root)
}

export function hasReplyFile(markdown: string, wanted: string, roots: readonly string[], imageOnly: boolean) {
  const root: SyntaxNode = parser.parse(markdown)
  linkReplyCode(root, roots)
  const definitions = new Map<string, string>()
  const references = new Set<string>()
  let found = false
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url)
    }
    if ((node.type === 'imageReference' || !imageOnly && node.type === 'linkReference') && node.identifier) references.add(node.identifier)
    if ((node.type === 'image' || !imageOnly && node.type === 'link') && node.url &&
      replyFilePath(node.url, roots) === wanted) found = true
    if (node.children) for (const child of node.children.toReversed()) pending.push(child)
  }
  return found || [...references].some(id => {
    const url = definitions.get(id)
    return url !== undefined && replyFilePath(url, roots) === wanted
  })
}
