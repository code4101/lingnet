import { createClient } from './client.ts'
import { harnesses, keyOf, sessionNameLimit, type Harness, type Overview, type SessionRef } from './domain.ts'
import { browserDraftScope, draftAttachments, localDraft, restoreLegacySessionDraft, sessionDrafts, type SessionDraft } from './local-drafts.ts'
import { legacyDraftPrefix, selectionHref } from './router.ts'

type OriginalDraft = SessionRef & {
  text: string
  files: { path: string; name: string; size: number; media_type: string }[]
}

export type LegacyBrowserDraft = OriginalDraft & ({ existing: true } | {
  existing?: false
  folder: string
  parent: SessionRef | null
  name?: string
  cwd?: string
})

export function writableBrowserDraft(view: Overview, draft: { ai: Harness; folder: string; parent: SessionRef | null }) {
  const folder = view.folders.find(row => row.id === draft.folder && row.writable && !row.archived && !row.source)
  const parent = draft.parent
  return !!folder && (view.harnesses?.includes(draft.ai) ?? folder.harness === draft.ai) &&
    (!parent || view.sessions.some(row => row.ai === parent.ai && row.id === parent.id && row.folder === folder.id && !row.archived))
}

async function draftFiles(source: OriginalDraft, token: string, signal: AbortSignal) {
  const files: File[] = []
  for (const original of source.files) {
    const response = await fetch('/api/lingnet/admin/chat/uploads/file?path=' + encodeURIComponent(original.path), {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', redirect: 'error', signal,
    })
    if (!response.ok) throw new Error(`旧草稿附件暂不可用：${original.name}`)
    const blob = await response.blob()
    if (blob.size !== original.size) throw new Error(`旧草稿附件大小不符：${original.name}`)
    files.push(new File([blob], original.name, { type: original.media_type || blob.type }))
  }
  return files
}

const withDraftLock = <T>(key: string, signal: AbortSignal, work: () => Promise<T>) =>
  navigator.locks ? navigator.locks.request('lingnet:legacy-draft:' + key, { signal }, work) : work()

async function restoreExistingDraft(api: ReturnType<typeof createClient>, view: Overview, source: OriginalDraft,
  scope: string, token: string, signal: AbortSignal, confirmation?: string) {
  if (!/^[\w.-]{1,200}$/.test(source.id) || source.id === '.' || source.id === '..') throw new Error('旧草稿地址无效')
  const session = { ai: source.ai, id: source.id }
  const current = view.sessions.find(row => keyOf(row) === keyOf(session))
  const historical = !current || current.archived ? await api.conversation(session, signal, token) : undefined
  const row = historical?.session ?? current
  const folder = view.folders.find(entry => entry.id === row?.folder)
  const permitted = row && !row.liveTerminal && !row.renewing && (view.harnesses?.includes(source.ai) ?? folder?.harness === source.ai)
    && (row.archived ? historical?.canReopenArchive : folder?.writable && !folder.source)
  if (!permitted) throw new Error('原会话当前不可编辑')
  const key = scope + keyOf(session)
  const route = selectionHref({ session })
  const descriptors = source.files.map(({ path, name, size, media_type }) => [path, name, size, media_type])
  const input = new TextEncoder().encode(JSON.stringify([source.text, descriptors]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  const fingerprint = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  const merge = confirmation === fingerprint
  const conflict = { merge: fingerprint }
  return withDraftLock(key, signal, async () => {
    const state = await restoreLegacySessionDraft(scope, key, fingerprint, source.text, undefined, merge, signal)
    if (state === 'restored') return route
    if (state === 'merge-required') return conflict
    const files = await draftFiles(source, token, signal)
    const result = await restoreLegacySessionDraft(scope, key, fingerprint, source.text, files, merge, signal)
    return result === 'restored' ? route : conflict
  })
}

export async function importLegacyDraft(apiRoot: string, source: LegacyBrowserDraft, owner: string, token: string, signal: AbortSignal,
  confirmation?: string) {
  const id = legacyDraftPrefix + source.id
  if (!owner || !token || !harnesses.includes(source.ai)) {
    throw new Error('旧草稿地址无效')
  }
  const api = createClient(apiRoot)
  const view = await api.overview(signal, token)
  if (view.mode !== 'native' || view.viewer?.id !== owner) throw new Error('当前账号无法接续旧草稿')
  const scope = browserDraftScope('native', owner)
  if (source.existing) return restoreExistingDraft(api, view, source, scope, token, signal, confirmation)
  if (!/^[\w-]{1,100}$/.test(id) || id === legacyDraftPrefix) throw new Error('旧草稿地址无效')
  if (view.sessions.some(row => row.ai === source.ai && row.id === id)) return selectionHref({ session: { ai: source.ai, id } })
  if (!writableBrowserDraft(view, source)) throw new Error('原分组或父会话当前不可编辑')

  const name = source.name?.trim()
  const draft: SessionDraft = { ai: source.ai, id, folder: source.folder, parent: source.parent,
    defaultCwd: source.cwd || undefined, ...(name && name.length <= sessionNameLimit ? { title: { name, revision: 1 } } : {}) }
  const key = scope + keyOf(draft)
  const route = selectionHref({ draft })
  async function save() {
    signal.throwIfAborted()
    if (sessionDrafts.read(scope).some(row => row.ai === draft.ai && row.id === id)) return route
    const files = await draftFiles(source, token, signal)
    signal.throwIfAborted()
    await draftAttachments.save(scope, key, files)
    signal.throwIfAborted()
    localDraft.save(key, source.text)
    if (localDraft.read(key) !== source.text) throw new Error('浏览器无法保存旧草稿正文')
    sessionDrafts.save(scope, draft)
    if (!sessionDrafts.read(scope).some(row => row.ai === draft.ai && row.id === id)) throw new Error('浏览器无法保存旧草稿')
    return route
  }
  return withDraftLock(key, signal, save)
}
