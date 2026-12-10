import { harnesses, type Harness, type Selection } from './domain.ts'

export const collectionRoute = (hash: string) => hash === '#collection' || hash.startsWith('#collection/')
export const deviceRoute = (hash: string) => hash === '#node' || hash.startsWith('#node/')
export const readPeerRoute = (hash: string) => /^#sessions\/device\/([a-zA-Z0-9][\w.-]{0,99})$/.exec(hash)?.[1]
export const peerHref = (key: string) => `#sessions/device/${encodeURIComponent(key)}`
export const legacyDraftPrefix = 'legacy-browser-'
export function readDraftRoute(hash: string) {
  const match = /^#sessions\/(codex|claude-code|dsh)\/draft\/(legacy-browser-[\w-]+)$/.exec(hash)
  if (match && match[2]!.length <= 100) return { ai: match[1] as Harness, id: match[2]! }
}

export function readRoute(hash: string): Selection {
  if (readDraftRoute(hash)) return {}
  try {
    const [, ai, id] = hash.split('/').map(decodeURIComponent)
    if ((hash.startsWith('#sessions/') || collectionRoute(hash) || deviceRoute(hash)) && id && harnesses.includes(ai as Harness)) {
      return { session: { ai: ai as Harness, id } }
    }
  } catch { /* A malformed historical URL opens the workspace. */ }
  return {}
}

export function selectionHref(selection: Selection) {
  if (selection.session) return `#sessions/${selection.session.ai}/${encodeURIComponent(selection.session.id)}`
  const { draft } = selection
  if (draft?.id.startsWith(legacyDraftPrefix)) return `#sessions/${draft.ai}/draft/${encodeURIComponent(draft.id)}`
  return '#sessions'
}
