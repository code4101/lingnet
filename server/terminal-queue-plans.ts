import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { keyOf, queuePlanTaskLimit, type QueuePlanBranch, type QueuePlanGroup, type SessionComment, type SessionRef } from '../src/domain.ts'
import { nativeAttachmentSizes } from '../src/attachments.ts'
import type { QueuePlanRow } from './queue-planner.ts'
import { ServiceError } from './service-error.ts'
import { terminalQueueComments } from './terminal-history.ts'
import { terminalImages, type TerminalImage } from './terminal-images.ts'

export type TerminalPlanSettings = { model: string; resource: string; effort: string }
export const defaultTerminalPlan = { model: '', resource: '', effort: '' }
export const terminalPlanFolder = 'local-terminal-plans'

export function terminalPlanSettings(value: unknown): TerminalPlanSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const source = value as Record<string, unknown>
  if (Object.keys(source).some(key => !Object.hasOwn(defaultTerminalPlan, key))) return
  const { model = '', resource = '', effort = '' } = source
  if (typeof model !== 'string' || typeof resource !== 'string' || typeof effort !== 'string' ||
      [model, resource, effort].some(value => value.length > 200 || /[\x00-\x1f\x7f]/.test(value))) return
  return { model, resource, effort }
}

export function terminalPlanBaseline(db: DatabaseSync, thread: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_terminal_autoplan'").get()) return null
  const row = db.prepare('SELECT settings FROM legacy_terminal_autoplan WHERE thread=?').get(thread)
  return row ? terminalPlanSettings(JSON.parse(String(row.settings))) ?? null : null
}

export function projectTerminalAutoPlans(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='terminal_queue_autoplan'").get()) return []
  return db.prepare('SELECT thread,settings FROM terminal_queue_autoplan ORDER BY thread').all().flatMap(row => {
    const session = String(row.thread)
    const expected = terminalPlanBaseline(db, session)
    const current = row.settings === null ? null : terminalPlanSettings(JSON.parse(String(row.settings)))
    if (!current && row.settings !== null) throw new Error('终端自动排程配置无效 ' + session)
    return JSON.stringify(expected) === JSON.stringify(current) ? [] : [{ session, expected, current }]
  })
}

type Slot = QueuePlanRow & { position: number }
export type TerminalPlanSource = { id: string; text: string; images: TerminalImage[]; comments: SessionComment[] }
type BranchAdmission = (task: string, sources: readonly TerminalPlanSource[]) => { session: SessionRef; item: string } | undefined
const signature = (rows: readonly QueuePlanRow[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')

export function terminalQueueRevision(attempt: number, position: number, text: string,
  images: readonly { name: string; digest: string }[]) {
  return createHash('sha256').update(JSON.stringify([attempt, position, text, images.map(({ name, digest }) => ({ name, digest }))])).digest('hex')
}

export class TerminalQueuePlans {
  private readonly db: DatabaseSync
  private readonly parallelEnabled: boolean

  constructor(db: DatabaseSync, parallelEnabled = false) {
    this.db = db
    this.parallelEnabled = parallelEnabled
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_queue_autoplan (
      thread TEXT PRIMARY KEY, settings TEXT, generation TEXT NOT NULL, settled TEXT
    );
    CREATE TABLE IF NOT EXISTS terminal_queue_transfers (
      item TEXT PRIMARY KEY REFERENCES terminal_queue(id), thread TEXT NOT NULL,
      destination TEXT NOT NULL REFERENCES sessions(key), branch_item TEXT NOT NULL REFERENCES receipts(id),
      source_revision TEXT NOT NULL, comments TEXT NOT NULL CHECK(json_valid(comments))
    );`)
  }

  settings(thread: string) {
    const row = this.db.prepare('SELECT settings,generation,settled FROM terminal_queue_autoplan WHERE thread=?').get(thread)
    if (row) return { settings: row.settings === null ? null : terminalPlanSettings(JSON.parse(String(row.settings))) ?? null,
      generation: String(row.generation), settled: row.settled }
    return { settings: terminalPlanBaseline(this.db, thread), generation: 'legacy', settled: null }
  }

  set(thread: string, settings: TerminalPlanSettings | null) {
    this.db.prepare(`INSERT INTO terminal_queue_autoplan VALUES (?,?,?,NULL)
      ON CONFLICT(thread) DO UPDATE SET settings=excluded.settings,generation=excluded.generation,settled=NULL`)
      .run(thread, settings && JSON.stringify(settings), randomUUID())
  }

  inheritSettings(previous: string, successor: string) {
    const { settings, generation } = this.settings(previous)
    if (settings || generation !== 'legacy') this.db.prepare(`INSERT INTO terminal_queue_autoplan VALUES (?,?,?,NULL)
      ON CONFLICT DO NOTHING`).run(successor, settings && JSON.stringify(settings), randomUUID())
  }

  capture(target: SessionRef): Slot[] {
    const rows = this.db.prepare(`SELECT q.id,q.text,q.attempt,q.state,q.sent,q.edit_token,COALESCE(q.position,q.seq) AS position,
      p.pause_at AS pause,m.item AS model,EXISTS(SELECT 1 FROM terminal_deliveries d
        WHERE d.id='terminal-queue:'||q.id||':'||q.attempt AND d.state IN ('sending','uncertain','delivered')) AS claimed FROM terminal_queue q
      LEFT JOIN terminal_queue_policies p ON p.item=q.id LEFT JOIN terminal_queue_models m ON m.item=q.id
      WHERE q.target=? AND q.state<>'done' AND COALESCE(p.guide,0)=0 ORDER BY position`).all(target.id)
    const images = this.db.prepare('SELECT name,digest FROM terminal_queue_images WHERE item=? ORDER BY slot')
    const sourceLimit = Math.min(queuePlanTaskLimit, Math.floor(72_000 / Math.max(1, Math.min(100, rows.length))))
    const result: Slot[] = []
    let segment = 0
    for (const row of rows) {
      if (row.state !== 'pending' || row.claimed || row.edit_token || row.pause !== null || row.model !== null) {
        segment++
        continue
      }
      const id = String(row.id), text = String(row.text)
      const attached = images.all(id).map(file => ({ name: String(file.name), digest: String(file.digest) }))
      const revision = terminalQueueRevision(Number(row.attempt), Number(row.position), text, attached)
      result.push({ id, text: text.slice(0, sourceLimit), segment, position: Number(row.position), revision,
        ...(this.parallelEnabled && row.sent === 0 && text.length <= sourceLimit ? { branchable: true } : {}),
        ...(attached.length ? { files: attached.map(file => String(file.name).slice(0, 100)) } : {}) })
      if (result.length === 100) break
    }
    return result
  }

  candidate(target: SessionRef, thread: string) {
    const state = this.settings(thread)
    if (!state.settings || this.paused(target)) return
    const rows = this.capture(target)
    const current = signature(rows)
    if (rows.length < 2 || current === state.settled) return
    return { ...state, rows, signature: current }
  }

  waiting(target: SessionRef) {
    const thread = this.db.prepare('SELECT thread FROM terminal_tabs WHERE target=?').get(target.id)?.thread
    return typeof thread === 'string' && !!this.candidate(target, thread)
  }

  apply(target: SessionRef, thread: string, original: readonly QueuePlanRow[], order: readonly string[],
    parallel: readonly QueuePlanGroup[] = [], admit?: BranchAdmission) {
    return this.atomic(() => {
      if (!this.sameThread(target, thread)) throw new ServiceError(409, '终端线程已变化，请重新排程')
      return this.applyPlan(thread, this.capture(target), original, order, parallel, admit)
    })
  }

  settle(target: SessionRef, thread: string, generation: string, before: string, order?: readonly string[],
    parallel: readonly QueuePlanGroup[] = [], admit?: BranchAdmission) {
    return this.atomic(() => {
      if (!this.sameThread(target, thread)) return
      const current = this.candidate(target, thread)
      if (!current?.settings || current.generation !== generation || current.signature !== before) return
      const applied = order ? this.applyPlan(thread, current.rows, current.rows, order, parallel, admit) : 0
      this.db.prepare(`INSERT INTO terminal_queue_autoplan VALUES (?,?,?,?) ON CONFLICT(thread)
        DO UPDATE SET settled=excluded.settled`).run(thread, JSON.stringify(current.settings), generation, signature(this.capture(target)))
      return applied
    })
  }

  private applyPlan(thread: string, current: Slot[], original: readonly QueuePlanRow[], order: readonly string[],
    parallel: readonly QueuePlanGroup[], admit?: BranchAdmission) {
    if (!admit) return this.reorder(current, original, order)
    const slots = new Map(current.map(row => [row.id, row]))
    const planned = new Map(original.map(row => [row.id, row]))
    const branched = new Set<string>()
    const ordered = new Set(order)
    const branches: QueuePlanBranch[] = []
    const save = this.db.prepare('INSERT INTO terminal_queue_transfers VALUES (?,?,?,?,?,?)')
    const retire = this.db.prepare("UPDATE terminal_queue SET state='done',attempt=attempt+1 WHERE id=? AND state='pending' AND sent=0")
    const clearNotes = this.db.prepare('DELETE FROM terminal_queue_comments WHERE item=?')
    for (const group of parallel.slice(0, 3)) {
      const first = slots.get(group.ids[0]!)
      const segment = planned.get(group.ids[0]!)?.segment
      const task = group.task.trim()
      if (!first || !task || task.length > queuePlanTaskLimit || new Set(group.ids).size !== group.ids.length ||
          !group.ids.every(id => {
            const before = planned.get(id), after = slots.get(id)
            return !branched.has(id) && !ordered.has(id) && before?.branchable && after?.branchable &&
              before.segment === segment && after.segment === first.segment && before.revision === after.revision
          })) continue
      const sources = this.branchSources(group.ids.map(id => slots.get(id)!))
      if (!sources) continue
      const accepted = admit(task, sources)
      if (!accepted) continue
      for (const source of sources) {
        save.run(source.id, thread, keyOf(accepted.session), accepted.item, slots.get(source.id)!.revision, JSON.stringify(source.comments))
        if (!retire.run(source.id).changes) throw new ServiceError(409, '原终端消息已不再等待派发')
        clearNotes.run(source.id)
        branched.add(source.id)
      }
      branches.push({ task, ids: group.ids, session: accepted.session })
    }
    return { moved: this.reorder(current.filter(row => !branched.has(row.id)), original, order), branches }
  }

  private branchSources(slots: Slot[]): TerminalPlanSource[] | undefined {
    const sizes = this.db.prepare('SELECT length(bytes) AS size FROM terminal_queue_images WHERE item=? ORDER BY slot')
    try { nativeAttachmentSizes(slots.flatMap(({ id }) => sizes.all(id).map(row => ({ size: Number(row.size) })))) }
    catch { return }
    const read = this.db.prepare('SELECT name,digest,bytes FROM terminal_queue_images WHERE item=? ORDER BY slot')
    try {
      return slots.map(({ id, text }) => ({ id, text, comments: terminalQueueComments(this.db, id),
        images: terminalImages(read.all(id).map(file => {
          if (!(file.bytes instanceof Uint8Array) || createHash('sha256').update(file.bytes).digest('hex') !== file.digest) {
            throw new ServiceError(409, '终端图片摘要不一致')
          }
          return { name: String(file.name), type: '', bytes: file.bytes }
        })) }))
    } catch (error) {
      if (error instanceof ServiceError) return
      throw error
    }
  }

  private reorder(current: Slot[], original: readonly QueuePlanRow[], order: readonly string[]) {
    const snapshot = new Map(original.map(row => [row.id, row]))
    const ranks = new Map(order.map((id, rank) => [id, rank]))
    const update = this.db.prepare('UPDATE terminal_queue SET position=? WHERE id=?')
    let group: Slot[] = [], moved = 0
    const apply = () => {
      const arranged = [...group].sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!)
      for (const [slot, row] of arranged.entries()) {
        if (group[slot]!.id !== row.id) { update.run(group[slot]!.position, row.id); moved++ }
      }
      group = []
    }
    for (const row of current) {
      const before = snapshot.get(row.id)
      if (before?.revision !== row.revision || !ranks.has(row.id)) { apply(); continue }
      if (group.length && group[0]!.segment !== row.segment) apply()
      group.push(row)
    }
    apply()
    return moved
  }

  private paused(target: SessionRef) {
    return !!this.db.prepare('SELECT 1 FROM terminal_queue_pauses WHERE target=?').get(target.id)
  }

  private sameThread(target: SessionRef, thread: string) {
    return this.db.prepare('SELECT thread FROM terminal_tabs WHERE target=?').get(target.id)?.thread === thread
  }

  private atomic<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = action(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
}
