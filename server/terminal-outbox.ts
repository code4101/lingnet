import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { commentTextLimit, type SessionRef, type TerminalModelControl, type TerminalQueueItem, type TerminalQueuePlacement } from '../src/domain.ts'
import { remapImageReferences } from '../src/terminal-image-references.ts'
import type { LiveClaudeTerminals } from './live-terminals.ts'
import { ServiceError } from './service-error.ts'
import { terminalWrite, type TerminalDelivery } from './terminal-delivery.ts'
import { terminalImagePlan, terminalImages, type TerminalImage, type TerminalImageFiles } from './terminal-images.ts'
import { legacyTerminalItems, legacyTerminalMayHaveDelivered, legacyTerminalPauseAt, legacyTerminalRequiresReview, type LegacyTerminalItem } from './legacy-terminal-source.ts'
import { legacyTerminalDigest, legacyTerminalImageText } from './legacy-terminal-payload.ts'
import { terminalQueueComments, terminalUnattachedComments, type TerminalCommentRecord } from './terminal-history.ts'
import { splitFeedbackTags } from './feedback-details.ts'
import { legacyTerminalModelControl, terminalModelBaseline, terminalModelControl } from './terminal-model-control.ts'

type LiveTerminal = Pick<LiveClaudeTerminals, 'checkpoint' | 'write' | 'acknowledged'> &
  Partial<Pick<LiveClaudeTerminals, 'locateCommentRecord'>>
type OutboxDelivery = Pick<TerminalDelivery, 'status' | 'outcome' | 'reconcile' | 'send'>
type Item = {
  id: string; target: string; text: string; state: TerminalQueueItem['state']; retry: number
  attempt: number; sent: number; thread: string | null; offset: number; guide: number; pauseAt: number | null; model: string | null
  edit_token: string | null
}
type BrowserHandoff = { owner: string; source: string; digest: string; paused: boolean }
const retryDelay = 3000
const confirmAfter = 60_000
const settleAfter = 15_000
const commentRetryDelay = 30_000
const targetOf = (id: string): SessionRef => ({ ai: 'claude-code', id })
const requestId = (row: Item) => 'terminal-queue:' + row.id + ':' + row.attempt
const messageDigest = (text: string, guide: boolean, files: readonly { name: string; digest: string }[]) =>
  createHash('sha256').update(JSON.stringify([text, guide, files.map(file => [file.name, file.digest])])).digest('hex')
const legacyQueueId = (id: string) => /^[\w-]{1,128}$/.test(id)
  ? id : 'legacy-terminal-' + createHash('sha256').update(id).digest('hex')
const firstInLane = `NOT EXISTS (SELECT 1 FROM terminal_queue earlier
  LEFT JOIN terminal_queue_policies policy ON policy.item=earlier.id
  WHERE earlier.target=terminal_queue.target AND earlier.state<>'done'
    AND COALESCE(policy.guide,0)=? AND (COALESCE(policy.guide,0)=0 OR earlier.edit_token IS NULL)
    AND COALESCE(earlier.position,earlier.seq)<COALESCE(terminal_queue.position,terminal_queue.seq))`

function legacyInput(item: LegacyTerminalItem, imageSupport: boolean) {
  const { row, images } = item
  if (row.kind !== 'message' || row.editing || typeof row.text !== 'string' ||
      !Array.isArray(row.attachments) || (images.length && !imageSupport)) return
  try {
    const files = row.attachments.map((file, index) => {
      const image = images[index]
      if (image?.status !== 'captured' || typeof image.base64 !== 'string' ||
          typeof file.name !== 'string' || !file.name || typeof file.tag !== 'string') throw new Error('旧终端图片不完整')
      return { name: file.name, tag: file.tag, type: typeof file.media_type === 'string' ? file.media_type : '',
        bytes: Buffer.from(image.base64, 'base64') }
    })
    const text = legacyTerminalImageText(row.text, files)
    const attachments = terminalImages(files)
    if (!text.trim() && !attachments.length) return
    if (files.length) terminalImagePlan(text, attachments, true)
    else terminalWrite({ text }, false)
    return { text, images: attachments }
  } catch { /* Preserve the original item for review if native transport cannot express it. */ }
}

function legacyPolicy(item: LegacyTerminalItem, imageSupport: boolean) {
  const { row } = item
  const savedEdit = row.kind === 'message' && row.editing && row.state === 'pending' && !legacyTerminalMayHaveDelivered(item)
  const source = savedEdit ? { ...item, row: { ...row, editing: false } } : item
  const input = legacyInput(source, imageSupport)
  const rawPause = legacyTerminalPauseAt(item)
  const safeControl = !row.editing && !legacyTerminalMayHaveDelivered(item)
  const pauseAt = safeControl ? rawPause ?? null : null
  const model = safeControl ? legacyTerminalModelControl(item) : undefined
  const guide = !!input && row.steer === true
  const retryable = !!input || pauseAt !== null || !!model
  const review = !retryable ? '旧终端项需核对原始内容或操作' :
    legacyTerminalRequiresReview(source, true) ? '请核对一代终端是否收到此输入' : null
  const editToken = savedEdit && !review ? 'legacy-edit-' + createHash('sha256').update(String(row.id)).digest('hex') : null
  return { input, pauseAt, guide, model, retryable, review, editToken }
}

/** Durable FIFO per visible iTerm2 tab. Receipt and transcript confirmation are independent. */
export class TerminalOutbox {
  private readonly db: DatabaseSync
  private readonly delivery: OutboxDelivery
  private readonly live: LiveTerminal
  private readonly now: () => number
  private readonly imageFiles?: TerminalImageFiles
  private ticking = false

  constructor(db: DatabaseSync, delivery: OutboxDelivery, live: LiveTerminal, now = Date.now, imageFiles?: TerminalImageFiles) {
    this.db = db
    this.delivery = delivery
    this.live = live
    this.now = now
    this.imageFiles = imageFiles
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, target TEXT NOT NULL, text TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','sending','confirming','uncertain','done')),
      retry INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
      thread TEXT, offset INTEGER NOT NULL DEFAULT 0, position INTEGER,
      edit_token TEXT, submission_digest TEXT, edited INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS terminal_queue_target ON terminal_queue(target,seq);
    CREATE TABLE IF NOT EXISTS terminal_queue_pauses (target TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS terminal_queue_images (
      item TEXT NOT NULL REFERENCES terminal_queue(id), slot INTEGER NOT NULL, name TEXT NOT NULL,
      digest TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(item,slot)
    );
    CREATE TABLE IF NOT EXISTS terminal_queue_edit_receipts (
      operation TEXT PRIMARY KEY, target TEXT NOT NULL, item TEXT NOT NULL REFERENCES terminal_queue(id),
      actor TEXT NOT NULL, fingerprint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS terminal_queue_policies (
      item TEXT PRIMARY KEY REFERENCES terminal_queue(id), guide INTEGER NOT NULL, pause_at INTEGER,
      CHECK(guide IN (0,1) AND (guide=0 OR pause_at IS NULL))
    );
    CREATE TABLE IF NOT EXISTS terminal_queue_models (
      item TEXT PRIMARY KEY REFERENCES terminal_queue(id), settings TEXT NOT NULL CHECK(json_valid(settings)), applied_order INTEGER
    );
    CREATE TABLE IF NOT EXISTS terminal_model_settings (
      thread TEXT PRIMARY KEY, settings TEXT NOT NULL CHECK(json_valid(settings))
    );
    CREATE TABLE IF NOT EXISTS terminal_queue_comments (
      item TEXT NOT NULL REFERENCES terminal_queue(id), id TEXT NOT NULL, remark TEXT NOT NULL,
      tag TEXT NOT NULL, author TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(item,id)
    );
    CREATE TABLE IF NOT EXISTS terminal_queue_comment_links (
      item TEXT PRIMARY KEY REFERENCES terminal_queue(id), target TEXT NOT NULL, thread TEXT NOT NULL,
      offset INTEGER NOT NULL, message TEXT NOT NULL, sha256 TEXT NOT NULL, UNIQUE(target,thread,offset)
    );
    CREATE TABLE IF NOT EXISTS terminal_browser_handoffs (
      item TEXT PRIMARY KEY REFERENCES terminal_queue(id), owner TEXT NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS terminal_legacy_bindings (
      source TEXT PRIMARY KEY, target TEXT NOT NULL UNIQUE, controls_version INTEGER NOT NULL DEFAULT 2
    );
    CREATE TABLE IF NOT EXISTS terminal_legacy_imports (
      item TEXT PRIMARY KEY REFERENCES terminal_queue(id), source TEXT NOT NULL REFERENCES terminal_legacy_bindings(source),
      legacy_id TEXT NOT NULL UNIQUE, request TEXT NOT NULL, receipt_source TEXT, digest TEXT, review TEXT,
      retryable INTEGER NOT NULL, possible_delivery INTEGER NOT NULL
    );`)
    if (!db.prepare('PRAGMA table_info(terminal_legacy_bindings)').all().some(column => column.name === 'controls_version')) {
      db.exec('ALTER TABLE terminal_legacy_bindings ADD COLUMN controls_version INTEGER NOT NULL DEFAULT 1')
    }
    if (!db.prepare('PRAGMA table_info(terminal_queue_models)').all().some(column => column.name === 'applied_order')) {
      db.exec('ALTER TABLE terminal_queue_models ADD COLUMN applied_order INTEGER')
    }
    const queueColumns = new Set(db.prepare('PRAGMA table_info(terminal_queue)').all().map(column => column.name))
    for (const [column, type] of [['position', 'INTEGER'], ['edit_token', 'TEXT'], ['submission_digest', 'TEXT'],
      ['edited', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!queueColumns.has(column)) db.exec(`ALTER TABLE terminal_queue ADD COLUMN ${column} ${type}`)
    }
  }

  private saveImages(id: string, images: readonly TerminalImage[]) {
    const store = this.db.prepare('INSERT INTO terminal_queue_images VALUES (?,?,?,?,?)')
    images.forEach((image, slot) => store.run(id, slot, image.name, image.digest, image.bytes))
  }

  waitingLegacySources() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_terminal_outbox_items'").get()) return new Set<string>()
    const rows = this.db.prepare(`SELECT DISTINCT json_extract(i.payload,'$.row.session_id') AS source
      FROM legacy_terminal_outbox_items i
      WHERE json_extract(i.payload,'$.row.ai')='claude-code' AND NOT EXISTS (
        SELECT 1 FROM terminal_legacy_bindings b WHERE b.source=json_extract(i.payload,'$.row.session_id'))`).all()
    return new Set(rows.map(row => String(row.source)))
  }

  /** Bind a whole stopped queue to a uniquely resolved original tab before its first write. */
  async adoptLegacy(resolveTabs: (sources: ReadonlySet<string>) => Promise<ReadonlyMap<string, SessionRef>>, current: () => boolean) {
    const held = new Set<string>()
    if (!current()) return held
    this.upgradeLegacyBindings()
    const sources = this.waitingLegacySources()
    if (!sources.size) return held
    const resolved = await resolveTabs(sources)
    for (const [source, target] of resolved) {
      if (!current()) break
      if (sources.has(source) && !this.bindLegacyQueue(source, target)) held.add(target.id)
    }
    return held
  }

  private bindLegacyQueue(source: string, target: SessionRef) {
    if (target.ai !== 'claude-code' || !target.id.startsWith('local-iterm-')) return false
    const items = legacyTerminalItems(this.db, source)
    if (!items.length) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.db.prepare('SELECT target FROM terminal_legacy_bindings WHERE source=?').get(source)
      if (previous) { this.db.exec('COMMIT'); return previous.target === target.id }
      if (this.db.prepare('SELECT 1 FROM terminal_legacy_bindings WHERE target=?').get(target.id) ||
          this.db.prepare("SELECT 1 FROM terminal_queue WHERE target=? AND state<>'done'").get(target.id) ||
          items.some(item => this.db.prepare('SELECT 1 FROM terminal_queue WHERE id=?').get(legacyQueueId(String(item.row.id))))) {
        this.db.exec('COMMIT')
        return false
      }
      this.db.prepare('INSERT INTO terminal_legacy_bindings (source,target,controls_version) VALUES (?,?,4)').run(source, target.id)
      if (items[0]!.paused) this.pause(target, true)
      const insert = this.db.prepare('INSERT INTO terminal_queue (id,target,text,state,retry,edit_token) VALUES (?,?,?,?,?,?)')
      const metadata = this.db.prepare('INSERT INTO terminal_legacy_imports VALUES (?,?,?,?,?,?,?,?,?)')
      for (const item of items) {
        const { row, receipt } = item
        const originalId = String(row.id)
        const id = legacyQueueId(originalId)
        const { input, pauseAt, guide, model, review, retryable, editToken } = legacyPolicy(item, !!this.imageFiles)
        const retry = !review && row.state === 'failed' && typeof row.updated_at === 'number' && Number.isFinite(row.updated_at)
          ? Math.round(row.updated_at * 1000) + 5000 : 0
        insert.run(id, target.id, input?.text ?? String(row.text), review ? 'uncertain' : 'pending', retry, editToken)
        if (input?.images.length) this.saveImages(id, input.images)
        if (pauseAt !== null || guide) this.savePolicy(id, guide, pauseAt)
        if (model) this.db.prepare('INSERT INTO terminal_queue_models (item,settings) VALUES (?,?)').run(id, JSON.stringify(model))
        this.saveLegacyComments(id, item.comments)
        const originalMessage = receipt?.kind === 'message' && typeof receipt.text === 'string' &&
          typeof receipt.steer === 'boolean' && Array.isArray(receipt.attachments)
        metadata.run(id, source, originalId, String(row.request_id), originalMessage ? String(receipt.session_id) : null,
          originalMessage ? legacyTerminalDigest(receipt.text, receipt.steer, receipt.attachments as unknown[]) : null,
          review, Number(retryable), Number(legacyTerminalMayHaveDelivered(item)))
      }
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Upgrade already bound entries without reviving anything the operator handled. */
  private upgradeLegacyBindings() {
    const bindings = this.db.prepare('SELECT source,controls_version FROM terminal_legacy_bindings WHERE controls_version<4').all()
    if (!bindings.length) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const imported = this.db.prepare(`SELECT i.item,i.retryable,q.attempt,q.state,q.sent FROM terminal_legacy_imports i
        JOIN terminal_queue q ON q.id=i.item WHERE i.source=? AND i.legacy_id=?`)
      const change = this.db.prepare("UPDATE terminal_queue SET state=?,text=?,edit_token=? WHERE id=? AND state='uncertain' AND attempt=0")
      const updateReview = this.db.prepare('UPDATE terminal_legacy_imports SET review=?,retryable=1 WHERE item=?')
      const complete = this.db.prepare('UPDATE terminal_legacy_bindings SET controls_version=4 WHERE source=?')
      for (const { source, controls_version: version } of bindings) {
        for (const item of legacyTerminalItems(this.db, String(source))) {
          const found = imported.get(source, String(item.row.id))
          if (!found || typeof found.item !== 'string') continue
          if (version === 1 && (found.state !== 'done' || Number(found.sent) > 0)) this.saveLegacyComments(found.item, item.comments)
          if (found.retryable !== 0 || found.attempt !== 0 || found.state !== 'uncertain') continue
          const { input, pauseAt, guide, model, review, editToken } = legacyPolicy(item, !!this.imageFiles)
          if (!editToken && !model && (version !== 1 || (!guide && pauseAt === null))) continue
          if (model) this.db.prepare('INSERT INTO terminal_queue_models (item,settings) VALUES (?,?)').run(found.item, JSON.stringify(model))
          if (guide || pauseAt !== null) this.savePolicy(found.item, guide, pauseAt)
          if (input?.images.length) this.saveImages(found.item, input.images)
          change.run(review ? 'uncertain' : 'pending', input?.text ?? String(item.row.text), editToken, found.item)
          updateReview.run(review, found.item)
        }
        complete.run(source)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private savePolicy(id: string, guide: boolean, pauseAt: number | null) {
    this.db.prepare('INSERT INTO terminal_queue_policies (item,guide,pause_at) VALUES (?,?,?)').run(id, Number(guide), pauseAt)
  }

  private saveLegacyComments(id: string, comments: LegacyTerminalItem['comments']) {
    const insert = this.db.prepare('INSERT INTO terminal_queue_comments VALUES (?,?,?,?,?,?) ON CONFLICT(item,id) DO NOTHING')
    for (const { id: key, remark, tag, author, created_at: created } of comments) {
      if (typeof key !== 'string' || !key || typeof remark !== 'string' || !remark.trim() ||
          typeof tag !== 'string' || typeof created !== 'number' || !Number.isFinite(created) ||
          created < 0 || created * 1000 > 8.64e15) throw new ServiceError(409, '一代终端批注记录无效')
      insert.run(id, key, remark, tag, typeof author === 'string' ? author : '', Math.round(created * 1000))
    }
  }

  importedBrowserReceipt(id: string, source: string, digest: string) {
    const receipt = this.db.prepare('SELECT receipt_source,digest FROM terminal_legacy_imports WHERE legacy_id=?').get(id)
    if (!receipt) return false
    if (receipt.receipt_source !== source || receipt.digest !== digest) {
      throw new ServiceError(409, '旧终端投递编号已绑定另一条消息')
    }
    return true
  }

  legacyRecoveryBlocked(target: SessionRef) {
    return !!this.db.prepare(`SELECT 1 FROM terminal_legacy_imports i JOIN terminal_queue q ON q.id=i.item
      WHERE q.target=? AND q.state='uncertain' LIMIT 1`).get(target.id)
  }

  private legacyConfirmationPending(target: SessionRef) {
    return !!this.db.prepare(`SELECT 1 FROM terminal_legacy_imports i JOIN terminal_queue q ON q.id=i.item
      WHERE q.target=? AND q.state='uncertain' AND i.possible_delivery=1 LIMIT 1`).get(target.id)
  }

  private priorityGuidePending(target: SessionRef, now: number) {
    const guide = this.db.prepare(`SELECT q.state,q.retry FROM terminal_queue q JOIN terminal_queue_policies p ON p.item=q.id
      WHERE q.target=? AND p.guide=1 AND q.state<>'done' AND q.edit_token IS NULL
      ORDER BY COALESCE(q.position,q.seq) LIMIT 1`).get(target.id)
    return !!guide && (guide.state !== 'pending' || Number(guide.retry) <= now)
  }

  browserReceipt(id: string, handoff: Pick<BrowserHandoff, 'owner' | 'source' | 'digest'>) {
    const row = this.db.prepare('SELECT owner,source,digest FROM terminal_browser_handoffs WHERE item=?').get(id)
    if (row && (row.owner !== handoff.owner || row.source !== handoff.source || row.digest !== handoff.digest)) {
      throw new ServiceError(409, '旧终端投递编号已绑定另一条消息')
    }
    return !!row
  }

  enqueue(target: SessionRef, id: string, text: string, images: readonly TerminalImage[] = [], handoff?: BrowserHandoff, guide = false) {
    if (!text.trim() && !images.length) throw new ServiceError(422, '终端队列消息不能为空')
    if (images.length) {
      if (!this.imageFiles) throw new ServiceError(503, '终端图片暂不可用')
      terminalImagePlan(text, images, true)
    } else terminalWrite({ text }, false)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (handoff && this.browserReceipt(id, handoff)) {
        this.db.exec('COMMIT')
        return
      }
      const inserted = this.db.prepare(`INSERT INTO terminal_queue (id,target,text,state,retry) VALUES (?, ?, ?, 'pending',0)
        ON CONFLICT(id) DO NOTHING`).run(id, target.id, text)
      if (inserted.changes) {
        this.saveImages(id, images)
        if (guide) this.savePolicy(id, true, null)
      } else {
        if (handoff) throw new ServiceError(409, '旧终端投递编号已被终端队列占用')
        const prior = this.db.prepare(`SELECT q.target,q.text,q.submission_digest,p.guide,p.pause_at,m.item AS model FROM terminal_queue q
          LEFT JOIN terminal_queue_policies p ON p.item=q.id LEFT JOIN terminal_queue_models m ON m.item=q.id WHERE q.id=?`).get(id)
        const attachments = this.db.prepare('SELECT name,digest FROM terminal_queue_images WHERE item=? ORDER BY slot').all(id)
        const digest = prior?.submission_digest ?? messageDigest(String(prior?.text), !!prior?.guide,
          attachments.map(file => ({ name: String(file.name), digest: String(file.digest) })))
        if (prior?.target !== target.id || prior.pause_at != null || prior.model != null || digest !== messageDigest(text, guide, images)) {
          throw new ServiceError(409, '终端队列编号已用于其他消息')
        }
      }
      if (handoff) {
        if (handoff.paused && !this.db.prepare(`SELECT 1 FROM terminal_browser_handoffs b
          JOIN terminal_queue q ON q.id=b.item WHERE q.target=? LIMIT 1`).get(target.id)) this.pause(target, true)
        this.db.prepare('INSERT INTO terminal_browser_handoffs VALUES (?,?,?,?)')
          .run(id, handoff.owner, handoff.source, handoff.digest)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  list(target: SessionRef): TerminalQueueItem[] {
    const rows = this.db.prepare(`SELECT q.id,q.text,q.state,q.retry,q.edit_token,COALESCE(p.guide,0) AS guide,p.pause_at AS pauseAt,m.settings AS model
      FROM terminal_queue q LEFT JOIN terminal_queue_policies p ON p.item=q.id LEFT JOIN terminal_queue_models m ON m.item=q.id
      WHERE q.target=? AND q.state<>'done' ORDER BY COALESCE(q.position,q.seq)`)
      .all(target.id) as unknown as Item[]
    const attachments = this.db.prepare('SELECT name,digest FROM terminal_queue_images WHERE item=? ORDER BY slot')
    const reviews = this.db.prepare('SELECT review,retryable FROM terminal_legacy_imports WHERE item=?')
    return rows.map(row => {
      const images = attachments.all(row.id).map(image => ({ name: String(image.name), digest: String(image.digest) }))
      const annotations = terminalQueueComments(this.db, row.id)
      const review = row.state === 'uncertain' ? reviews.get(row.id) : undefined
      return { id: row.id, text: row.text, state: row.state, retryAt: row.retry || undefined,
        ...(images.length ? { images: images.map(image => image.name), imageDigests: images.map(image => image.digest) } : {}),
        ...(row.state === 'pending' && row.pauseAt === null && !row.model ? { editRevision: messageDigest(row.text, !!row.guide, images) } : {}),
        ...(row.edit_token ? { editToken: row.edit_token } : {}),
        ...(row.guide ? { guide: true } : {}), ...(row.pauseAt !== null ? { pause: { resumeAt: row.pauseAt || null } } : {}),
        ...(row.model ? { modelControl: JSON.parse(row.model) as TerminalModelControl } : {}),
        ...(annotations.length ? { comments: annotations } : {}),
        ...(review ? { legacyReview: { detail: String(review.review ?? '请核对终端是否收到此输入'), retryable: review.retryable === 1 } } : {}) }
    })
  }

  queuedImage(target: SessionRef, item: string, slot: number, digest: string) {
    if (target.ai !== 'claude-code') return undefined
    // The digest fences requests from a stale queue row after attachments move or are replaced.
    const image = this.db.prepare(`SELECT image.bytes FROM terminal_queue_images image
      JOIN terminal_queue queue ON queue.id=image.item
      WHERE queue.target=? AND queue.state<>'done' AND image.item=? AND image.slot=? AND image.digest=?`)
      .get(target.id, item, slot, digest)
    return image?.bytes as Uint8Array | undefined
  }

  unattachedComments(target: SessionRef) {
    return terminalUnattachedComments(this.db, target)
  }

  guideMessage(target: SessionRef, id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare(`SELECT q.text,q.state,q.edit_token,p.guide,
        EXISTS (SELECT 1 FROM terminal_deliveries d WHERE d.id='terminal-queue:'||q.id||':'||q.attempt
          AND d.state IN ('sending','uncertain','delivered')) AS attempted FROM terminal_queue q
        LEFT JOIN terminal_queue_policies p ON p.item=q.id WHERE q.target=? AND q.id=? AND p.pause_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM terminal_queue_models m WHERE m.item=q.id)`).get(target.id, id)
      if (!row || (!row.guide && (row.state !== 'pending' || row.edit_token || row.attempted))) {
        throw new ServiceError(409, '只有未发送的待发消息可以转为引导')
      }
      if (!row.guide) {
        const digest = messageDigest(String(row.text), false, this.storedImages(id))
        this.db.prepare(`UPDATE terminal_queue SET submission_digest=COALESCE(submission_digest,?),
          attempt=attempt+1,retry=0,sent=0,thread=NULL,offset=0 WHERE id=?`).run(digest, id)
        this.db.prepare(`INSERT INTO terminal_queue_policies (item,guide,pause_at) VALUES (?,1,NULL)
          ON CONFLICT(item) DO UPDATE SET guide=1`).run(id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  editMessage(target: SessionRef, id: string, token: string, action: 'start' | 'cancel' | 'save',
    replacement?: { text: string; retain: number[]; files: readonly TerminalImage[]; imageNumbering?: 'final';
      receipt?: { operation: string; revision: string; actor: string } }) {
    if (!/^[\w-]{8,128}$/.test(token)) throw new ServiceError(422, '终端编辑编号无效')
    const receipt = replacement?.receipt
    const fingerprint = receipt && replacement && createHash('sha256').update(JSON.stringify([
      token, receipt.revision, replacement.text, replacement.retain, replacement.imageNumbering,
      replacement.files.map(({ name, digest }) => [name, digest]),
    ])).digest('hex')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (receipt) {
        const saved = this.db.prepare('SELECT target,item,actor,fingerprint FROM terminal_queue_edit_receipts WHERE operation=?')
          .get(receipt.operation)
        if (saved) {
          if (saved.target !== target.id || saved.item !== id || saved.actor !== receipt.actor || saved.fingerprint !== fingerprint) {
            throw new ServiceError(409, '终端改稿编号已用于其他保存')
          }
          this.db.exec('COMMIT')
          return
        }
      }
      const row = this.db.prepare(`SELECT q.text,q.edit_token,q.submission_digest,COALESCE(p.guide,0) AS guide FROM terminal_queue q
        LEFT JOIN terminal_queue_policies p ON p.item=q.id WHERE q.target=? AND q.id=? AND q.state='pending'
        AND p.pause_at IS NULL AND NOT EXISTS (SELECT 1 FROM terminal_queue_models m WHERE m.item=q.id)
        AND NOT EXISTS (SELECT 1 FROM terminal_deliveries d WHERE d.id='terminal-queue:'||q.id||':'||q.attempt
          AND d.state IN ('sending','uncertain','delivered'))`).get(target.id, id)
      if (!row || (row.edit_token !== token && (row.edit_token || action !== 'start'))) {
        throw new ServiceError(409, '终端消息正在发送或编辑状态已变化')
      }
      if (action === 'start') this.db.prepare('UPDATE terminal_queue SET edit_token=? WHERE id=?').run(token, id)
      else if (action === 'cancel') this.db.prepare('UPDATE terminal_queue SET edit_token=NULL WHERE id=?').run(id)
      else {
        if (!replacement) throw new ServiceError(422, '缺少编辑内容')
        const prior = this.storedImages(id)
        const oldDigest = messageDigest(String(row.text), !!row.guide, prior)
        if (receipt && oldDigest !== receipt.revision) throw new ServiceError(409, '原终端消息已变化，请核对本机改稿')
        if (new Set(replacement.retain).size !== replacement.retain.length ||
            replacement.retain.some(slot => !Number.isInteger(slot) || !prior[slot])) {
          throw new ServiceError(409, '终端附件已变化')
        }
        // New editors render the compact attachment order as the user edits. Older
        // callers still identify retained images by their positions before editing.
        const text = (replacement.imageNumbering === 'final' ? replacement.text :
          remapImageReferences(replacement.text, prior.length, replacement.retain.map(slot => slot + 1))).trim()
        const images = terminalImages([...replacement.retain.map(slot => prior[slot]!), ...replacement.files])
        if (replacement.retain.some((slot, index) => prior[slot]!.digest !== images[index]?.digest)) {
          throw new ServiceError(409, '终端附件校验失败')
        }
        if (images.length && !this.imageFiles) throw new ServiceError(503, '终端图片暂不可用')
        if (!text && !images.length) throw new ServiceError(422, '终端队列消息不能为空')
        if (images.length) terminalImagePlan(text, images, true)
        else terminalWrite({ text }, false)
        if (oldDigest === messageDigest(text, !!row.guide, images)) {
          this.db.prepare('UPDATE terminal_queue SET edit_token=NULL WHERE id=?').run(id)
        } else {
          this.db.prepare(`UPDATE terminal_queue SET edit_token=NULL,submission_digest=COALESCE(submission_digest,?),
            edited=1,text=?,attempt=attempt+1,retry=0,sent=0,thread=NULL,offset=0 WHERE id=?`).run(oldDigest, text, id)
          this.db.prepare('DELETE FROM terminal_queue_images WHERE item=?').run(id)
          this.saveImages(id, images)
        }
        if (receipt) this.db.prepare('INSERT INTO terminal_queue_edit_receipts VALUES (?,?,?,?,?)')
          .run(receipt.operation, target.id, id, receipt.actor, fingerprint!)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  changeComment(target: SessionRef, item: string, id: string, action: 'create' | 'edit' | 'remove', raw: unknown, author = '') {
    const body = raw as { remark?: unknown; tag?: unknown } | undefined
    const remark = typeof body?.remark === 'string' ? body.remark.trim() : ''
    if (action !== 'remove' && (!remark || [...remark].length > commentTextLimit ||
        (body?.tag !== undefined && (typeof body.tag !== 'string' || [...body.tag].length > 40)))) {
      throw new ServiceError(422, '终端批注正文或标签无效')
    }
    const tag = typeof body?.tag === 'string' ? splitFeedbackTags(body.tag).join(',') : ''
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!this.db.prepare(`SELECT 1 FROM terminal_queue q LEFT JOIN terminal_queue_policies p ON p.item=q.id
        WHERE q.id=? AND q.target=? AND (q.state<>'done' OR q.sent>0) AND p.pause_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM terminal_queue_models m WHERE m.item=q.id)`).get(item, target.id)) {
        throw new ServiceError(404, '终端排队消息不存在')
      }
      if (action === 'create') {
        const saved = this.db.prepare('INSERT INTO terminal_queue_comments VALUES (?,?,?,?,?,?) ON CONFLICT(item,id) DO NOTHING')
          .run(item, id, remark, tag, author, this.now())
        if (!saved.changes && !this.db.prepare(
          'SELECT 1 FROM terminal_queue_comments WHERE item=? AND id=? AND remark=? AND tag=? AND author=?',
        ).get(item, id, remark, tag, author)) throw new ServiceError(409, '批注编号已用于其他内容')
      } else if (action === 'edit') {
        if (!this.db.prepare('UPDATE terminal_queue_comments SET remark=?,tag=? WHERE item=? AND id=?')
          .run(remark, tag, item, id).changes) throw new ServiceError(404, '终端批注不存在')
      } else {
        this.db.prepare('DELETE FROM terminal_queue_comments WHERE item=? AND id=?').run(item, id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private pendingPositions(target: SessionRef) {
    return this.db.prepare(`SELECT q.id,COALESCE(q.position,q.seq) AS position FROM terminal_queue q
      WHERE q.target=? AND q.state='pending' AND NOT EXISTS (SELECT 1 FROM terminal_deliveries d
        WHERE d.id='terminal-queue:'||q.id||':'||q.attempt AND d.state IN ('sending','uncertain','delivered'))
      ORDER BY position`).all(target.id) as { id: string; position: number }[]
  }

  private place(target: SessionRef, item: string, placement: TerminalQueuePlacement) {
    const positions = this.pendingPositions(target)
    const ids = positions.map(row => row.id)
    const from = ids.indexOf(item)
    if (from < 0 || !ids.includes(placement.anchor) || item === placement.anchor) {
      throw new ServiceError(409, '终端队列位置已变化，请刷新后重试')
    }
    ids.splice(from, 1)
    ids.splice(ids.indexOf(placement.anchor) + (placement.side === 'after' ? 1 : 0), 0, item)
    const move = this.db.prepare('UPDATE terminal_queue SET position=? WHERE id=?')
    for (const [index, id] of ids.entries()) {
      if (id !== positions[index]!.id) move.run(positions[index]!.position, id)
    }
  }

  move(target: SessionRef, id: string, placement: TerminalQueuePlacement) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.place(target, id, placement)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  setPauseControl(target: SessionRef, id: string, resumeAt: unknown, edit: boolean, placement?: TerminalQueuePlacement) {
    if (resumeAt !== null && (typeof resumeAt !== 'number' || !Number.isSafeInteger(resumeAt) ||
        resumeAt <= 0 || resumeAt > 8.64e15)) throw new ServiceError(422, '预约继续时间无效')
    const pause = (resumeAt as number | null) ?? 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (edit) {
        const changed = this.db.prepare(`UPDATE terminal_queue_policies SET pause_at=?
          WHERE item=? AND pause_at IS NOT NULL AND EXISTS (
            SELECT 1 FROM terminal_queue q WHERE q.id=item AND q.target=? AND q.state='pending')`).run(pause, id, target.id)
        if (!changed.changes) throw new ServiceError(409, '暂停器已执行或不存在')
      } else {
        const inserted = this.db.prepare(`INSERT INTO terminal_queue(id,target,text,state,retry) VALUES (?,?,'','pending',0)
          ON CONFLICT(id) DO NOTHING`).run(id, target.id)
        if (inserted.changes) {
          this.savePolicy(id, false, pause)
          if (placement) this.place(target, id, placement)
        }
        else if (!this.db.prepare(`SELECT 1 FROM terminal_queue_policies p JOIN terminal_queue q ON q.id=p.item
          WHERE p.item=? AND q.target=? AND p.pause_at=?`).get(id, target.id, pause)) {
          throw new ServiceError(409, '暂停器编号已用于另一项操作')
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  paused(target: SessionRef) {
    return !!this.db.prepare('SELECT 1 FROM terminal_queue_pauses WHERE target=?').get(target.id)
  }

  modelSettings(thread: string): TerminalModelControl | undefined {
    const settings = this.db.prepare('SELECT settings FROM terminal_model_settings WHERE thread=?').get(thread)?.settings
    const baseline = terminalModelBaseline(this.db, thread)
    if (typeof settings === 'string') return { ...baseline, ...JSON.parse(settings) }
    return Object.keys(baseline).length ? baseline : undefined
  }

  inheritModelSettings(previous: string, successor: string) {
    const settings = this.modelSettings(previous)
    if (settings) this.db.prepare('INSERT INTO terminal_model_settings VALUES (?,?) ON CONFLICT DO NOTHING')
      .run(successor, JSON.stringify(settings))
  }

  setModelControl(target: SessionRef, id: string, value: unknown, edit: boolean, placement?: TerminalQueuePlacement) {
    const model = terminalModelControl(value)
    if (!model) throw new ServiceError(422, '终端模型设置无效')
    const encoded = JSON.stringify(model)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (edit) {
        if (!this.db.prepare(`UPDATE terminal_queue_models SET settings=? WHERE item=? AND EXISTS (
          SELECT 1 FROM terminal_queue q WHERE q.id=item AND q.target=? AND q.state='pending')`).run(encoded, id, target.id).changes) {
          throw new ServiceError(409, '终端模型控制项已执行或不存在')
        }
      } else {
        const inserted = this.db.prepare(`INSERT INTO terminal_queue(id,target,text,state,retry) VALUES (?,?,'','pending',0)
          ON CONFLICT(id) DO NOTHING`).run(id, target.id)
        if (inserted.changes) {
          this.db.prepare('INSERT INTO terminal_queue_models (item,settings) VALUES (?,?)').run(id, encoded)
          if (placement) this.place(target, id, placement)
        }
        else if (!this.db.prepare(`SELECT 1 FROM terminal_queue_models m JOIN terminal_queue q ON q.id=m.item
          WHERE m.item=? AND q.target=? AND m.settings=?`).get(id, target.id, encoded)) {
          throw new ServiceError(409, '终端模型控制编号已用于另一项操作')
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  pause(target: SessionRef, paused: boolean) {
    if (paused) this.db.prepare('INSERT INTO terminal_queue_pauses VALUES (?) ON CONFLICT DO NOTHING').run(target.id)
    else this.db.prepare('DELETE FROM terminal_queue_pauses WHERE target=?').run(target.id)
  }

  remove(target: SessionRef, id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.db.prepare(`UPDATE terminal_queue SET state='done',sent=0,retry=0,edit_token=NULL WHERE target=? AND id=? AND state='pending'
        AND NOT EXISTS (SELECT 1 FROM terminal_deliveries WHERE id='terminal-queue:'||terminal_queue.id||':'||terminal_queue.attempt
          AND state IN ('sending','uncertain','delivered'))`)
        .run(target.id, id)
      if (!changed.changes) throw new ServiceError(409, '这条终端消息当前无法移除')
      this.db.prepare('DELETE FROM terminal_queue_comments WHERE item=?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  review(target: SessionRef, id: string, delivered: boolean) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare("SELECT * FROM terminal_queue WHERE target=? AND id=? AND state='uncertain'")
        .get(target.id, id) as unknown as Item | undefined
      if (!row) throw new ServiceError(409, '终端队列消息当前无法核对')
      const legacy = this.db.prepare('SELECT retryable FROM terminal_legacy_imports WHERE item=?').get(id)
      if (!delivered && legacy?.retryable === 0) throw new ServiceError(409, '旧终端项需要核对原始内容，无法重新派发')
      const receipt = this.delivery.outcome(target, requestId(row))
      if (receipt === 'sending') throw new ServiceError(409, '终端目前仍在输入')
      if (receipt === 'uncertain') this.delivery.reconcile(target, requestId(row), delivered)
      if (delivered) {
        // Keep the verified write checkpoint for the later transcript match.
        this.db.prepare("UPDATE terminal_queue SET state='done',sent=?,retry=0 WHERE id=?")
          .run(legacy?.retryable === 0 ? 0 : this.now(), id)
      } else {
        this.db.prepare("UPDATE terminal_queue SET state='pending',attempt=attempt+1,sent=0,retry=0,thread=NULL,offset=0 WHERE id=?").run(id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async tick(signal?: AbortSignal, held: ReadonlySet<string> = new Set(), planning?: (target: SessionRef) => boolean,
    blocked?: (target: SessionRef) => boolean) {
    if (this.ticking || signal?.aborted) return
    this.ticking = true
    try {
      const rows = this.db.prepare(`WITH unsettled AS (
        SELECT q.*,COALESCE(q.position,q.seq) AS queuePosition,COALESCE(p.guide,0) AS guide,p.pause_at AS pauseAt,m.settings AS model FROM terminal_queue q
        LEFT JOIN terminal_queue_policies p ON p.item=q.id LEFT JOIN terminal_queue_models m ON m.item=q.id
        WHERE q.state<>'done' AND (COALESCE(p.guide,0)=0 OR q.edit_token IS NULL)
      ) SELECT * FROM unsettled q WHERE NOT EXISTS(
        SELECT 1 FROM unsettled earlier WHERE earlier.target=q.target AND earlier.guide=q.guide AND earlier.queuePosition<q.queuePosition
      ) ORDER BY q.guide DESC,q.queuePosition`).all() as unknown as Item[]
      for (const row of rows) {
        if (signal?.aborted) break
        const ordinary = !row.guide && row.pauseAt === null && !row.model
        if (row.state !== 'uncertain') await this.advance(row, held.has(row.target), signal, ordinary ? planning : undefined, blocked)
      }
      await this.reconcileSettledComments(signal)
    } finally { this.ticking = false }
  }

  private async reconcileSettledComments(signal?: AbortSignal) {
    if (!this.live.locateCommentRecord || signal?.aborted) return
    const rows = this.db.prepare(`SELECT q.id,q.target,q.thread,q.offset,q.text FROM terminal_queue q
      JOIN terminal_deliveries d ON d.target='claude-code/'||q.target AND d.id='terminal-queue:'||q.id||':'||q.attempt
      WHERE q.state='done' AND d.state='delivered' AND q.thread IS NOT NULL AND q.sent>0 AND q.retry<=?
        AND EXISTS (SELECT 1 FROM terminal_queue_comments c WHERE c.item=q.id)
        AND NOT EXISTS (SELECT 1 FROM terminal_queue_comment_links l WHERE l.item=q.id)
      ORDER BY q.retry,q.seq LIMIT 4`).all(this.now()) as unknown as (Pick<Item, 'id' | 'target' | 'offset' | 'text'> & { thread: string })[]
    for (const row of rows) {
      if (signal?.aborted) break
      const files = this.storedImages(row.id)
      let proof: TerminalCommentRecord | undefined
      if (!files.length) {
        proof = await this.live.locateCommentRecord(targetOf(row.target), row.thread, row.offset, row.text, []).catch(() => undefined)
      } else {
        try {
          const images = terminalImages(files)
          if (images.every((image, index) => image.digest === files[index]?.digest)) {
            const { parts } = terminalImagePlan(row.text, images, true)
            const digests = parts.flatMap(part => typeof part === 'string' ? [] : [part.digest])
            proof = await this.live.locateCommentRecord(targetOf(row.target), row.thread, row.offset, row.text, digests)
          }
        } catch { /* Unsupported or vanished transcript images leave the comment unbound. */ }
      }
      if (signal?.aborted) break
      const bound = proof && this.db.prepare(`INSERT INTO terminal_queue_comment_links VALUES (?,?,?,?,?,?)
        ON CONFLICT DO NOTHING`).run(row.id, row.target, row.thread, proof.offset, proof.message, proof.sha256).changes
      if (!bound) this.db.prepare('UPDATE terminal_queue SET retry=? WHERE id=?').run(this.now() + commentRetryDelay, row.id)
    }
  }

  private storedImages(id: string) {
    return this.db.prepare('SELECT name,bytes,digest FROM terminal_queue_images WHERE item=? ORDER BY slot')
      .all(id) as unknown as { name: string; bytes: Uint8Array; digest: string }[]
  }

  private async advance(row: Item, held: boolean, signal?: AbortSignal, planning?: (target: SessionRef) => boolean,
    blocked?: (target: SessionRef) => boolean) {
    const target = targetOf(row.target)
    const receipt = this.delivery.outcome(target, requestId(row))
    const now = this.now()
    const change = (state: string, retry = 0) => {
      if (state !== row.state || retry !== row.retry) this.db.prepare(
        "UPDATE terminal_queue SET state=?,retry=?,edit_token=CASE WHEN ?='pending' THEN edit_token END WHERE id=? AND state=? AND attempt=?",
      ).run(state, retry, state, row.id, row.state, row.attempt)
    }
    if (receipt === 'sending') return
    if (receipt === 'uncertain') { change('uncertain'); return }
    if (receipt === 'delivered') {
      if (!row.thread) { change('uncertain'); return }
      const imageCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM terminal_queue_images WHERE item=?').get(row.id)?.n ?? 0)
      if (await this.live.acknowledged(row.thread, row.offset, row.text, imageCount)) { change('done'); return }
      if (!imageCount && row.text.trimStart().startsWith('/') && now >= row.sent + settleAfter && await this.live.checkpoint(target)) {
        change('done')
      } else if (now >= row.sent + confirmAfter) change('uncertain')
      else change('confirming')
      return
    }
    if (row.state === 'sending') {
      change(receipt === 'retryable' ? 'pending' : 'uncertain', now + retryDelay)
      return
    }
    if (row.state !== 'pending' || row.edit_token || held || blocked?.(target) || now < row.retry || (!row.guide && this.paused(target)) || this.delivery.status(target) ||
        planning?.(target) ||
        this.legacyConfirmationPending(target)) return
    if (!row.guide) {
      if (this.priorityGuidePending(target, now)) return
      const last = this.db.prepare("SELECT MAX(sent) AS sent FROM terminal_queue WHERE target=? AND state='done'").get(row.target)
      if (last?.sent && now < Number(last.sent) + settleAfter) return
    }
    const checkpoint = await this.live.checkpoint(target)
    if (!checkpoint || (row.guide ? !(checkpoint.guideReady ?? checkpoint.idle) : !checkpoint.idle) || signal?.aborted || blocked?.(target)) return
    if (!row.guide && this.priorityGuidePending(target, this.now())) return
    if (row.model) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const applied = this.db.prepare(`UPDATE terminal_queue SET state='done',thread=? WHERE id=? AND state='pending'
          AND EXISTS (SELECT 1 FROM terminal_queue_models WHERE item=? AND settings=?)
          AND NOT EXISTS (SELECT 1 FROM terminal_queue_pauses WHERE target=?) AND ${firstInLane}`)
          .run(checkpoint.thread, row.id, row.id, row.model, row.target, row.guide)
        if (applied.changes) {
          this.db.prepare(`UPDATE terminal_queue_models SET applied_order=(SELECT COALESCE(MAX(applied_order),0)+1
            FROM terminal_queue_models) WHERE item=?`).run(row.id)
          this.db.prepare(`INSERT INTO terminal_model_settings VALUES (?,?) ON CONFLICT(thread)
            DO UPDATE SET settings=json_patch(terminal_model_settings.settings,excluded.settings)`).run(checkpoint.thread, row.model)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      return
    }
    if (row.pauseAt !== null) {
      if (row.pauseAt > 0 && row.pauseAt <= this.now()) this.db.prepare(`UPDATE terminal_queue SET state='done'
        WHERE id=? AND state='pending' AND EXISTS (SELECT 1 FROM terminal_queue_policies WHERE item=? AND pause_at=?)
        AND NOT EXISTS (SELECT 1 FROM terminal_queue_pauses WHERE target=?) AND ${firstInLane}`)
        .run(row.id, row.id, row.pauseAt, row.target, row.guide)
      return
    }
    const stored = this.storedImages(row.id)
    let input
    if (stored.length) {
      try {
        const images = terminalImages(stored)
        if (!this.imageFiles || images.some((image, index) => image.digest !== stored[index]?.digest)) throw new Error('图片不可用')
        input = await this.imageFiles.prepare(terminalImagePlan(row.text, images, true))
      } catch {
        change('pending', now + retryDelay)
        return
      }
    } else input = terminalWrite({ text: row.text }, false)
    try {
      if (planning?.(target) || blocked?.(target)) return
      await this.delivery.send(target, requestId(row), input, async current => {
        if (!row.guide && this.priorityGuidePending(target, this.now())) return false
        const claimed = this.db.prepare(`UPDATE terminal_queue SET state='sending',sent=?,thread=?,offset=?
          WHERE id=? AND state='pending' AND edit_token IS NULL AND attempt=? AND (?=1 OR NOT EXISTS (SELECT 1 FROM terminal_queue_pauses WHERE target=?))
            AND ${firstInLane}`)
          .run(this.now(), checkpoint.thread, checkpoint.offset, row.id, row.attempt, row.guide, row.target, row.guide)
        return !!claimed.changes && this.live.write(target, input.parts, input.submit, () => !signal?.aborted && current(), checkpoint, !!row.guide)
      })
    } catch (error) {
      // The receipt classifies the failure on the next poll. A concurrent direct input may have claimed this tab.
      if (!(error instanceof ServiceError)) throw error
    }
  }
}
