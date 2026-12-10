import type { QueueEditPayload, Submission } from './client.ts'
import { harnesses, keyOf, sessionNameLimit, type Attachment, type ChatMessage, type DraftTitle, type Selection, type SessionRef } from './domain.ts'

export type SessionDraft = NonNullable<Selection['draft']> & { defaultCwd?: string; title?: DraftTitle }
export const browserDraftScope = (mode?: string, owner?: string) => `${mode}/${owner ? encodeURIComponent(owner) + '/' : ''}`

const DB = 'lingnet'
function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, 3)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('outbox')) request.result.createObjectStore('outbox', { keyPath: 'id' })
      if (!request.result.objectStoreNames.contains('terminal-input-images')) request.result.createObjectStore('terminal-input-images')
      if (!request.result.objectStoreNames.contains('draft-attachments')) request.result.createObjectStore('draft-attachments')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
async function transact<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>, name = 'outbox'): Promise<T> {
  const db = await open()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(name, mode)
      const request = action(transaction.objectStore(name))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error ?? new Error('本地保存失败'))
      transaction.onerror = () => reject(transaction.error ?? request.error)
    })
  } finally { db.close() }
}
export const terminalInputImages = {
  read: (id: string) => transact<File[] | undefined>('readonly', store => store.get(id), 'terminal-input-images'),
  remove: (id: string) => transact('readwrite', store => store.delete(id), 'terminal-input-images'),
}
export type TerminalInputValue = { text: string; submit: boolean; queued?: true; guide?: true } | { key: string; choice?: string }
export interface TerminalDraft { revision: string; text: string; files: File[]; inlineImages?: number[] }
export interface PendingTerminalInput { id: string; input: TerminalInputValue; files: File[]; draftRevision?: string }
interface TerminalComposerState { draft?: TerminalDraft; pending?: PendingTerminalInput }
const terminalComposerKey = (scope: string) => ['composer', scope]
export const terminalComposerScope = ({ ai, id }: SessionRef, owner?: string) => JSON.stringify([owner, ai, id])
const receiptListeners = new Map<string, Set<(pending?: PendingTerminalInput) => void>>()

function publishReceipt(scope: string, pending?: PendingTerminalInput) {
  receiptListeners.get(scope)?.forEach(listener => listener(pending))
}

// The original pending records use string keys. A separate key keeps old databases readable.
function changeTerminalComposer(scope: string, change: (state: TerminalComposerState) => TerminalComposerState) {
  const key = terminalComposerKey(scope)
  return transact<TerminalComposerState | undefined>('readwrite', store => {
    const request = store.get(key)
    request.onsuccess = () => {
      const previous = request.result ?? {}
      const next = change(previous)
      if (next === previous) return
      if (next.draft || next.pending) store.put(next, key)
      else store.delete(key)
    }
    return request
  }, 'terminal-input-images')
}

export const terminalComposer = {
  async read(scope: string): Promise<TerminalComposerState> {
    return await transact<TerminalComposerState | undefined>('readonly', store => store.get(terminalComposerKey(scope)),
      'terminal-input-images') ?? {}
  },
  save(scope: string, draft?: TerminalDraft) {
    return changeTerminalComposer(scope, state => ({ ...state, draft }))
  },
  async begin(scope: string, pending: PendingTerminalInput, draft?: TerminalDraft) {
    const previous = await changeTerminalComposer(scope, state =>
      state.pending ? state : { draft: state.draft ?? draft, pending })
    const accepted = previous?.pending ?? pending
    publishReceipt(scope, accepted)
    return accepted
  },
  async settle(scope: string, id: string, delivered: boolean): Promise<TerminalComposerState> {
    const previous = await changeTerminalComposer(scope, state => terminalSettlement(state, id, delivered))
    const state = terminalSettlement(previous ?? {}, id, delivered)
    publishReceipt(scope, state.pending)
    return state
  },
  subscribe(scope: string, listener: (pending?: PendingTerminalInput) => void) {
    const listeners = receiptListeners.get(scope) ?? new Set()
    receiptListeners.set(scope, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) receiptListeners.delete(scope)
    }
  },
}

function terminalSettlement(state: TerminalComposerState, id: string, delivered: boolean): TerminalComposerState {
  if (state.pending?.id !== id) return state
  return { draft: delivered && state.pending.draftRevision === state.draft?.revision ? undefined : state.draft }
}

export const draftAttachments = {
  async all(scope: string) {
    const range = IDBKeyRange.bound([scope], [scope, []], false, true)
    const entries = await transact<{ key: string; files: File[] }[]>('readonly', store => store.getAll(range), 'draft-attachments')
    return new Map(entries.map(entry => [entry.key, entry.files]))
  },
  async save(scope: string, key: string, files: File[]) {
    const address = [scope, key]
    if (files.length) await transact('readwrite', store => store.put({ key, files }, address), 'draft-attachments')
    else await transact('readwrite', store => store.delete(address), 'draft-attachments')
  },
}

export interface LocalQueueEdit {
  item: string
  operation: string
  token: string
  originalText: string
  text: string
  files: File[]
}

export interface SavedQueueEdit extends LocalQueueEdit, QueueEditPayload {
  originalAttachments: Attachment[]
}

export interface SavedTerminalQueueEdit extends LocalQueueEdit {
  revision: string
  retain: number[]
  originalImages: string[]
}

/** Save the original-item edit intent and file bytes before attempting the request. */
function editJournal<Edit extends LocalQueueEdit>(kind: string) {
  const storeName = 'draft-attachments'
  const events = new EventTarget()
  const prefixOf = (scope: string, target: SessionRef) => [kind, scope, keyOf(target)]
  return {
    list(scope: string, target: SessionRef) {
      const prefix = prefixOf(scope, target)
      return transact<Edit[]>('readonly', store => store.getAll(IDBKeyRange.bound(prefix, [...prefix, []], false, true)), storeName)
    },
    async store(scope: string, target: SessionRef, edit: Edit, expected?: string) {
      const key = [...prefixOf(scope, target), edit.item]
      const previous = await transact<Edit | undefined>('readwrite', store => {
        const request = store.get(key)
        request.onsuccess = () => {
          if (request.result?.operation === expected) store.put(edit, key)
        }
        return request
      }, storeName)
      if (previous?.operation !== expected) throw new Error('本机改稿已变化，请先核对')
      events.dispatchEvent(new Event('change'))
    },
    async remove(scope: string, target: SessionRef, edit: Edit) {
      const key = [...prefixOf(scope, target), edit.item]
      const previous = await transact<Edit | undefined>('readwrite', store => {
        const request = store.get(key)
        request.onsuccess = () => {
          if (request.result?.operation === edit.operation) store.delete(key)
        }
        return request
      }, storeName)
      events.dispatchEvent(new Event('change'))
      return previous?.operation === edit.operation
    },
    subscribe(listener: () => void) {
      events.addEventListener('change', listener)
      return () => events.removeEventListener('change', listener)
    },
  }
}
export type QueueEditJournal<Edit extends LocalQueueEdit> = ReturnType<typeof editJournal<Edit>>
export const queuedEdits = editJournal<SavedQueueEdit>('queue-edit')
export const terminalQueuedEdits = editJournal<SavedTerminalQueueEdit>('terminal-queue-edit')

const draftTextKey = (key: string) => `lingnet:draft:${key}`
type LegacyDraftRestore = 'ready' | 'merge-required' | 'restored'

/** Check and merge against the latest local composer. Files and the import receipt commit together. */
export async function restoreLegacySessionDraft(scope: string, key: string, fingerprint: string, text: string,
  files: File[] | undefined, merge: boolean, signal: AbortSignal): Promise<LegacyDraftRestore> {
  const address = [scope, key]
  const receiptKey = ['legacy-session-restore', key]
  const textKey = draftTextKey(key)
  let result: LegacyDraftRestore = 'ready'
  let written: { previous: string | null; next: string } | undefined
  let failure: unknown
  try {
    await transact('readwrite', store => {
      const receipt = store.get(receiptKey)
      receipt.onsuccess = () => {
        if (receipt.result?.includes(fingerprint)) { result = 'restored'; return }
        const attachment = store.get(address)
        attachment.onsuccess = () => {
          try {
            signal.throwIfAborted()
            const previous = localStorage.getItem(textKey)
            const current = previous ?? ''
            const retained = (attachment.result?.files ?? []) as File[]
            if (!merge && (current.trim() || retained.length || draftQuotes.read(key).length)) {
              result = 'merge-required'
              return
            }
            if (!files) return
            const next = !text || current === text || current.endsWith('\n\n' + text)
              ? current : current.trim() ? current + '\n\n' + text : text
            if (next !== current) {
              localStorage.setItem(textKey, next)
              written = { previous, next }
            }
            if (files.length) store.put({ key, files: [...retained, ...files] }, address)
            store.put([...(receipt.result ?? []).slice(-31), fingerprint], receiptKey)
            result = 'restored'
          } catch (error) {
            failure = error
            store.transaction.abort()
          }
        }
      }
      return receipt
    }, 'draft-attachments')
    return result
  } catch (error) {
    if (written && localStorage.getItem(textKey) === written.next) {
      if (written.previous === null) localStorage.removeItem(textKey)
      else localStorage.setItem(textKey, written.previous)
    }
    throw failure ?? error
  }
}

export interface LocalMessage extends Submission {
  createdAt: number
  mode: 'demo' | 'native' | 'compatibility'
  failure?: string
  /** 后端已接收，等待会话快照确认同一条队列项；确认前不再重发，也不从 UI 消失。 */
  sentAt?: number
  /** 新会话第一条提交成功后，本地行跟随新会话而不是原草稿。 */
  sentSession?: SessionRef
}
export const outgoing = {
  put: (message: LocalMessage) => transact('readwrite', store => store.put(message)),
  remove: (id: string) => transact('readwrite', store => store.delete(id)),
  all: () => transact<LocalMessage[]>('readonly', store => store.getAll()),
  read: (id: string) => transact<LocalMessage | undefined>('readonly', store => store.get(id)),
  markSent: (id: string, session?: SessionRef) => transact('readwrite', store => {
    const request = store.get(id)
    request.onsuccess = () => {
      if (request.result) store.put({ ...request.result, sentAt: Date.now(), sentSession: session })
    }
    return request
  }),
  setFailure: (id: string, failure: string | undefined) => transact('readwrite', store => {
    const request = store.get(id)
    request.onsuccess = () => {
      if (request.result) store.put({ ...request.result, failure })
    }
    return request
  }),
}

export interface DraftQuote {
  id: string
  role: ChatMessage['role']
  text: string
  /** 只引用消息中的选中片段；完整消息仍保留在会话上下文里。 */
  partial?: boolean
  /** 同一条消息可以加入多段引用，用本地唯一键区分草稿卡片。 */
  uid?: string
}

export const draftQuotes = {
  read(key: string, previous?: string): DraftQuote[] {
    try {
      const rows = JSON.parse(localStorage.getItem(`lingnet:quotes:${key}`) ??
        (previous ? localStorage.getItem(`lingnet:quotes:${previous}`) : null) ?? '[]')
      return Array.isArray(rows) ? rows.filter(row => row && typeof row.id === 'string' && row.id &&
        (row.role === 'user' || row.role === 'assistant') && typeof row.text === 'string' &&
        (row.partial === undefined || typeof row.partial === 'boolean') &&
        (row.uid === undefined || typeof row.uid === 'string')) : []
    } catch { return [] }
  },
  save(key: string, quotes: DraftQuote[], previous?: string) {
    try {
      if (quotes.length) localStorage.setItem(`lingnet:quotes:${key}`, JSON.stringify(quotes))
      else localStorage.removeItem(`lingnet:quotes:${key}`)
      if (previous) localStorage.removeItem(`lingnet:quotes:${previous}`)
    } catch { /* The open composer keeps the quotation available for this send. */ }
  },
}

export const localDraft = {
  read(key: string, previous?: string) {
    try {
      return localStorage.getItem(draftTextKey(key)) ??
        (previous ? localStorage.getItem(draftTextKey(previous)) : null) ?? ''
    } catch { return '' }
  },
  save(key: string, text: string, previous?: string) {
    try {
      if (text) localStorage.setItem(draftTextKey(key), text)
      else localStorage.removeItem(draftTextKey(key))
      if (previous) localStorage.removeItem(draftTextKey(previous))
    } catch { /* The durable outbox still surfaces submission failures. */ }
  },
}

export const sessionDrafts = {
  key(scope: string) { return `lingnet:session-drafts:${scope}` },
  read(scope: string): SessionDraft[] {
    try {
      const rows = JSON.parse(localStorage.getItem(sessionDrafts.key(scope)) ?? '[]')
      if (!Array.isArray(rows)) return []
      return rows.filter(row => row && typeof row.id === 'string' && typeof row.folder === 'string' &&
        (row.defaultCwd === undefined || typeof row.defaultCwd === 'string') &&
        harnesses.includes(row.ai) && (row.parent === null || row.parent && typeof row.parent.id === 'string' &&
          harnesses.includes(row.parent.ai)) && (row.branchMessage === undefined ||
          row.parent && typeof row.branchMessage === 'string' && row.branchMessage.length <= 100)).map(row => ({
        ...row,
        title: row.title && typeof row.title.name === 'string' && row.title.name.length <= sessionNameLimit &&
          row.title.name.trim() && Number.isSafeInteger(row.title.revision) && row.title.revision > 0 ? row.title : undefined,
      }))
    } catch { return [] }
  },
  save(scope: string, draft: SessionDraft, remove = false) {
    const rows = sessionDrafts.read(scope).filter(row => row.id !== draft.id)
    if (!remove) rows.push(draft)
    try { localStorage.setItem(sessionDrafts.key(scope), JSON.stringify(rows)) } catch { /* The selected draft stays usable. */ }
  },
  rename(scope: string, id: string, name: string) {
    const draft = sessionDrafts.read(scope).find(item => item.id === id)
    if (!draft || draft.title?.name === name) return
    sessionDrafts.save(scope, { ...draft, title: { name, revision: Math.max(Date.now(), (draft.title?.revision ?? 0) + 1) } })
  },
}
