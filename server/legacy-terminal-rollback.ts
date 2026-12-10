import type { DatabaseSync } from 'node:sqlite'
import { terminalImagePlan, terminalImages } from './terminal-images.ts'
import { terminalQueueComments } from './terminal-history.ts'
import { terminalModelControl } from './terminal-model-control.ts'

const nativeId = /^[\w-]{1,80}$/
type Joined = { item: string; owner: string | null; source: string | null; digest: string | null; target: string; text: string; state: string
  attempt: number; paused: number; latest: string | null; sourceObserved: number; guide: number; pauseAt: number | null; model: string | null
  editToken: string | null }
type Image = { name: string; digest: string; bytes: Uint8Array }

export function projectTerminalMessage(item: string, input: string, files: Image[], budget: { remaining: number }) {
  const invalid = () => new Error('终端回切正文或图片无效 ' + item)
  const normalized = input.replace(/\r\n/g, '\n')
  if (Buffer.byteLength(normalized) > 32_000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) throw invalid()
  const images = terminalImages(files)
  const attachments = images.map(({ name, bytes, mime, digest }, index) => {
    if (digest !== files[index]?.digest || !name || name.length > 240) throw invalid()
    budget.remaining -= 4 * Math.ceil(bytes.length / 3)
    if (budget.remaining < 0) throw new Error('回切包超过 128 MiB')
    return { id: 'terminal-' + item + '-' + (index + 1), name, type: mime, size: bytes.length, sha256: digest,
      base64: Buffer.from(bytes).toString('base64') }
  })
  const text = images.length ? terminalImagePlan(normalized, images, true).parts
    .map(part => typeof part === 'string' ? part : '[Image #' + (images.indexOf(part) + 1) + ']').join('') : normalized
  return { text, ...(attachments.length ? { attachments } : {}) }
}

/** Carry one ordering across inherited and native entries, even though V1 imports them in two batches. */
export function projectTerminalQueueOrder(db: DatabaseSync, changes: readonly { id: string; session: string; disposition: string }[]) {
  if (!db.prepare('PRAGMA table_info(terminal_queue)').all().some(column => column.name === 'position')) return []
  const imports = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='terminal_legacy_imports'").get()
  const ranks = new Map(db.prepare(`SELECT ${imports ? 'COALESCE(i.legacy_id,q.id)' : 'q.id'} AS id,
    COALESCE(q.position,q.seq) AS rank,q.position FROM terminal_queue q
    ${imports ? 'LEFT JOIN terminal_legacy_imports i ON i.item=q.id' : ''} WHERE q.state<>'done'`).all()
    .map(row => [row.id, row]))
  const queues = new Map<string, { id: string; rank: number; moved: boolean }[]>()
  for (const item of changes) {
    if (item.disposition === 'retired') continue
    const source = ranks.get(item.id)
    if (!source || typeof source.rank !== 'number' || !Number.isSafeInteger(source.rank) || source.rank < 1) {
      throw new Error('终端回切缺少队列顺序 ' + item.id)
    }
    const queue = queues.get(item.session) ?? []
    queue.push({ id: item.id, rank: source.rank, moved: source.position !== null })
    queues.set(item.session, queue)
  }
  return [...queues].flatMap(([session, queue]) => {
    if (new Set(queue.map(row => row.rank)).size !== queue.length) throw new Error('终端回切队列位置重复 ' + session)
    return queue.some(row => row.moved) ? [{ session, items: queue.sort((a, b) => a.rank - b.rank).map(row => row.id) }] : []
  })
}

/** Send bindings from the stopped workspace; V1 verifies the raw record in its own transcript. */
export function projectLegacyTerminalComments(db: DatabaseSync) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
  if (!tables.has('terminal_queue_comments')) return []
  const hasLinks = tables.has('terminal_queue_comment_links')
  const rows = db.prepare(`SELECT q.id,q.thread,${hasLinks ? 'l.offset,l.message,l.sha256' : 'NULL AS offset,NULL AS message,NULL AS sha256'}
    FROM terminal_queue q
    ${hasLinks ? `LEFT JOIN terminal_queue_comment_links l ON l.item=q.id AND l.target=q.target AND l.thread=q.thread
      AND l.offset>=q.offset AND q.sent>0 AND EXISTS (SELECT 1 FROM terminal_history h WHERE h.target=q.target AND h.thread=q.thread)
      AND EXISTS (SELECT 1 FROM terminal_deliveries d WHERE d.target='claude-code/'||q.target
        AND d.id='terminal-queue:'||q.id||':'||q.attempt AND d.state='delivered')` : ''}
    WHERE q.state='done' AND EXISTS (SELECT 1 FROM terminal_queue_comments c WHERE c.item=q.id) ORDER BY q.seq`).all()
  return rows.map(({ id, thread, offset, message, sha256 }) => {
    if (typeof thread !== 'string' || !nativeId.test(thread) || typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) || offset < 0 || typeof message !== 'string' || !/^[\w-]{1,80}\.\d{1,4}$/.test(message) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error('已发终端批注缺少一代正文回切证明 ' + String(id))
    }
    return { thread, offset, message, sha256, comments: terminalQueueComments(db, String(id)) }
  })
}

export function terminalRollbackDisposition(state: string, receipt: unknown) {
  const unsent = (state === 'pending' && (!receipt || receipt === 'retryable')) ||
    (state === 'sending' && receipt === 'retryable')
  return state === 'done' ? 'retired' : unsent ? 'pending' : 'review'
}

export function claimTerminalRollbackTarget(targets: Map<string, string>, session: string, target: string) {
  const prior = targets.get(session)
  if (prior && prior !== target) throw new Error('多个终端标签的待发队列对应到同一个一代线程 ' + session)
  targets.set(session, target)
}

/** Project terminal inputs separately from web message history. */
export function projectLegacyTerminalRollback(db: DatabaseSync, budget: { remaining: number }, targets = new Map<string, string>()) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
  if (!tables.has('terminal_queue')) return []
  const history = tables.has('terminal_tabs')
  const policies = tables.has('terminal_queue_policies')
  const models = tables.has('terminal_queue_models')
  const editing = db.prepare('PRAGMA table_info(terminal_queue)').all().some(column => column.name === 'edit_token')
  const browser = tables.has('terminal_browser_handoffs')
  const imported = tables.has('terminal_legacy_imports')
  const comments = tables.has('terminal_queue_comments')
  if (comments && db.prepare(`SELECT 1 FROM terminal_queue_comments c
    LEFT JOIN terminal_queue q ON q.id=c.item WHERE q.id IS NULL LIMIT 1`).get()) {
    throw new Error('终端批注缺少队列原件')
  }
  if (browser && db.prepare(`SELECT 1 FROM terminal_browser_handoffs h
    LEFT JOIN terminal_queue q ON q.id=h.item WHERE q.id IS NULL LIMIT 1`).get()) throw new Error('终端浏览器回执缺少队列原件')
  const rows = db.prepare(`SELECT q.id AS item,q.target,q.text,q.state,q.attempt,
    ${editing ? 'q.edit_token' : 'NULL'} AS editToken,
    ${browser ? 'h.owner,h.source,h.digest' : 'NULL AS owner,NULL AS source,NULL AS digest'},
    ${policies ? 'COALESCE(p.guide,0) AS guide,p.pause_at AS pauseAt' : '0 AS guide,NULL AS pauseAt'},
    ${models ? 'm.settings AS model' : 'NULL AS model'},
    EXISTS(SELECT 1 FROM terminal_queue_pauses p WHERE p.target=q.target) AS paused,
    ${history ? `t.thread AS latest, EXISTS(SELECT 1 FROM terminal_history s
      WHERE s.target=q.target AND s.thread=${browser ? 'COALESCE(h.source,t.thread)' : 't.thread'}) AS sourceObserved` : 'NULL AS latest,0 AS sourceObserved'}
    FROM terminal_queue q
    ${browser ? 'LEFT JOIN terminal_browser_handoffs h ON h.item=q.id' : ''}
    ${history ? 'LEFT JOIN terminal_tabs t ON t.target=q.target' : ''}
    ${policies ? 'LEFT JOIN terminal_queue_policies p ON p.item=q.id' : ''}
    ${models ? 'LEFT JOIN terminal_queue_models m ON m.item=q.id' : ''}
    WHERE (q.state<>'done' ${browser ? 'OR h.item IS NOT NULL' : ''}
      ${comments ? 'OR EXISTS (SELECT 1 FROM terminal_queue_comments c WHERE c.item=q.id)' : ''})
    ${imported ? 'AND NOT EXISTS (SELECT 1 FROM terminal_legacy_imports i WHERE i.item=q.id)' : ''}
    ORDER BY q.seq`).all() as unknown as Joined[]
  const readFiles = db.prepare('SELECT name,digest,bytes FROM terminal_queue_images WHERE item=? ORDER BY slot')
  const outcome = db.prepare('SELECT state FROM terminal_deliveries WHERE target=? AND id=?')
  return rows.map(row => {
    const invalid = () => new Error('终端回切证据不完整 ' + row.item)
    const fromBrowser = row.owner !== null
    if (!(fromBrowser ? /^[\w-]{8,64}$/ : /^[\w-]{1,128}$/).test(row.item) ||
        (fromBrowser && (!row.owner || row.owner.length > 200 || !row.source || !nativeId.test(row.source) ||
          !row.digest || !/^[a-f0-9]{64}$/.test(row.digest) || row.pauseAt !== null)) ||
        !/^local-iterm-[\w-]{1,80}$/.test(row.target) ||
        typeof row.text !== 'string' ||
        !['done', 'pending', 'sending', 'confirming', 'uncertain'].includes(row.state) ||
        !Number.isSafeInteger(row.attempt) || row.attempt < 0 || ![0, 1].includes(row.guide) ||
        (row.pauseAt !== null && (!Number.isSafeInteger(row.pauseAt) || row.pauseAt < 0 || row.pauseAt > 8.64e15 ||
          row.guide !== 0 || row.text !== ''))) throw invalid()
    // Only follow an iTerm2 tab to its newer native ID when the original was observed on that same tab.
    const session = row.sourceObserved && row.latest ? row.latest : row.source
    if (!session || !nativeId.test(session)) throw invalid()
    if (row.state !== 'done') claimTerminalRollbackTarget(targets, session, row.target)
    const state = outcome.get('claude-code/' + row.target, `terminal-queue:${row.item}:${row.attempt}`)?.state
    const disposition = terminalRollbackDisposition(row.state, state)
    if (row.editToken !== null && (disposition !== 'pending' || row.pauseAt !== null || row.model !== null ||
        !/^[\w-]{1,128}$/.test(row.editToken))) throw invalid()
    const annotations = comments && disposition !== 'retired' ? terminalQueueComments(db, row.item) : []
    const files = readFiles.all(row.item) as unknown as Image[]
    const modelControl = row.model === null ? undefined : terminalModelControl(JSON.parse(row.model))
    if ((files.length && row.pauseAt !== null) || (row.model !== null &&
        (!modelControl || fromBrowser || row.pauseAt !== null || row.guide || row.text || files.length || annotations.length))) throw invalid()
    const origin = fromBrowser ? { owner: row.owner, source: row.source, digest: row.digest } : {
      native: true, ...(row.pauseAt !== null ? { pauseAt: row.pauseAt } : {}),
      ...(modelControl ? { modelControl } : {}),
    }
    return { id: row.item, ...origin, session, paused: !!row.paused,
      disposition, ...projectTerminalMessage(row.item, row.text, files, budget), ...(row.guide ? { steer: true } : {}),
      ...(row.editToken ? { editing: true } : {}),
      ...(annotations.length ? { comments: annotations } : {}) }
  })
}
