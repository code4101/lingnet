import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionRef, TerminalRecoveryView } from '../src/domain.ts'
import type { LiveClaudeTerminals, TerminalCheckpoint } from './live-terminals.ts'
import { afterFailure, attemptPrompt, initialAttempt } from './native-recovery.ts'
import { ServiceError } from './service-error.ts'
import { TerminalDelivery, terminalWrite } from './terminal-delivery.ts'
import { terminalImagePlan, terminalImages, type TerminalImage, type TerminalImageFiles } from './terminal-images.ts'
import type { TerminalHandoffFiles } from './terminal-handoff-files.ts'

type LiveTerminal = Pick<LiveClaudeTerminals, 'checkpoint' | 'write' | 'acknowledgedAt'> &
  Partial<Pick<LiveClaudeTerminals, 'manualHandoff'>>
type Action = {
  id: string; phase: TerminalRecoveryView['phase']; retries: number; due: number
  thread: string; failure: string; offset: number; original: string; context: string; imageCount?: number
  generation?: number
  manual?: { pid: number; document: string }; issue?: string
}
type Row = { target: string; body: string; frozen: number; sent: number; retry: number; confirmed: number; echo_offset: number | null }
type Config = { delay: number; limit: number; enabled: boolean }
const inputReviewAfter = 60_000
const targetOf = (id: string): SessionRef => ({ ai: 'claude-code', id })
const receiptId = (id: string) => 'terminal-auto:' + id
const safe = (text: string, limit: number) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').slice(-limit)

/** A stable tab owns one current action, even when /clear changes the Claude session ID. */
export class TerminalRecovery {
  private readonly db: DatabaseSync
  private readonly delivery: TerminalDelivery
  private readonly live: LiveTerminal
  private readonly config: Config
  private readonly now: () => number
  private readonly imageFiles?: TerminalImageFiles
  private readonly handoffFiles?: TerminalHandoffFiles
  private readonly inheritSettings?: (previous: string, successor: string) => void

  constructor(db: DatabaseSync, delivery: TerminalDelivery, live: LiveTerminal, config: Config, now = Date.now,
    imageFiles?: TerminalImageFiles, handoffFiles?: TerminalHandoffFiles,
    inheritSettings?: (previous: string, successor: string) => void) {
    this.db = db
    this.delivery = delivery
    this.live = live
    this.config = config
    this.now = now
    this.imageFiles = imageFiles
    this.handoffFiles = handoffFiles
    this.inheritSettings = inheritSettings
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_recovery (
      target TEXT PRIMARY KEY, body TEXT NOT NULL, frozen INTEGER NOT NULL DEFAULT 0,
      sent INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0,
      echo_offset INTEGER
    );
    CREATE TABLE IF NOT EXISTS terminal_recovery_images (
      target TEXT NOT NULL REFERENCES terminal_recovery(target) ON DELETE CASCADE,
      slot INTEGER NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(target,slot)
    )`)
    if (!db.prepare('PRAGMA table_info(terminal_recovery)').all().some(column => column.name === 'echo_offset')) {
      db.exec('ALTER TABLE terminal_recovery ADD COLUMN echo_offset INTEGER')
    }
  }

  private row(target: SessionRef) {
    return this.db.prepare('SELECT * FROM terminal_recovery WHERE target=?').get(target.id) as Row | undefined
  }

  holds(): string[] {
    return this.db.prepare('SELECT target FROM terminal_recovery').all().map(row => String(row.target))
  }

  pendingThreads() {
    return this.db.prepare('SELECT target,body FROM terminal_recovery').all().map(row => ({
      target: targetOf(String(row.target)), thread: (JSON.parse(String(row.body)) as Action).thread,
    }))
  }

  manualActive(target: SessionRef) {
    return !!this.db.prepare(`SELECT 1 FROM terminal_recovery WHERE target=? AND json_type(body,'$.manual')='object'`).get(target.id)
  }

  async startManual(target: SessionRef, id: string, thread: string, current: () => boolean, signal?: AbortSignal) {
    if (!this.live.manualHandoff || !this.handoffFiles) throw new ServiceError(409, '终端换新暂不可用')
    if (this.manualActive(target)) return this.status(target)!
    if (this.row(target) || this.delivery.status(target)) throw new ServiceError(409, '标签已有输入或续流等待处理')
    if (this.delivery.outcome(target, receiptId(id))) throw new ServiceError(409, '此换新请求已处理')
    const snapshot = await this.live.manualHandoff(target, thread, signal)
    try { await this.handoffFiles.prepare(snapshot.document) }
    catch { throw new ServiceError(503, '终端交接文件无法保存') }
    if (!current() || signal?.aborted) throw new ServiceError(409, '终端状态已变化，请重新核对')
    if (this.manualActive(target)) return this.status(target)!
    if (this.row(target) || this.delivery.status(target)) throw new ServiceError(409, '标签已有输入或续流等待处理')
    const action: Action = { id, phase: 'renew', retries: 0, thread, offset: snapshot.offset,
      due: this.now(), failure: '', original: '', context: '', manual: { pid: snapshot.pid, document: snapshot.document } }
    this.db.prepare('INSERT INTO terminal_recovery(target,body) VALUES (?,?)').run(target.id, JSON.stringify(action))
    return this.status(target)!
  }

  cancelManual(target: SessionRef, id: string) {
    const row = this.row(target)
    const state = this.status(target)
    if (!row || state?.id !== id || !state.manual || state.state !== 'review') {
      throw new ServiceError(409, '当前换新无需结束')
    }
    const receipt = this.delivery.outcome(target, receiptId(id))
    if (receipt === 'sending' || receipt === 'uncertain') {
      throw new ServiceError(409, '请先核对终端输入是否送达')
    }
    this.db.prepare('DELETE FROM terminal_recovery WHERE target=? AND body=?').run(target.id, row.body)
  }

  status(target: SessionRef): TerminalRecoveryView | null {
    const row = this.row(target)
    if (!row) return null
    const action: Action = JSON.parse(row.body)
    const receipt = this.delivery.outcome(target, receiptId(action.id))
    const review = row.frozen || receipt === 'uncertain' || (!!row.sent && !row.confirmed
      && (receipt === 'delivered') && this.now() >= row.sent + inputReviewAfter)
    const state = review ? 'review' : !this.config.enabled && !action.manual ? 'disabled'
      : (receipt === 'delivered' || receipt === 'sending' || !!row.confirmed) ? 'waiting' : 'scheduled'
    return { id: action.id, phase: action.phase, retries: action.retries, state, dueAt: Math.max(row.retry, action.due),
      ...(action.manual ? { manual: true as const } : {}), ...(action.issue ? { issue: action.issue } : {}),
      ...(action.manual && receipt === 'uncertain' ? { needsReceipt: true as const } : {}) }
  }

  private freeze(row: Row, action: Action, issue: string) {
    this.db.prepare('UPDATE terminal_recovery SET frozen=1,body=? WHERE target=? AND body=?')
      .run(JSON.stringify({ ...action, issue }), row.target, row.body)
  }

  private replace(row: Row, action: Action) {
    return this.db.prepare(`UPDATE terminal_recovery SET body=?, frozen=0,sent=0,retry=0,confirmed=0,echo_offset=NULL
      WHERE target=? AND body=? AND frozen=?`).run(JSON.stringify(action), row.target, row.body, row.frozen)
  }

  private handoff(row: Row, action: Action, checkpoint: TerminalCheckpoint) {
    const successor: Action = { ...action, id: randomUUID(), phase: 'handoff', retries: 0, due: this.now(),
      thread: checkpoint.thread, offset: checkpoint.offset, failure: '' }
    if (!action.manual || !this.inheritSettings) {
      this.replace(row, successor)
      return
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.replace(row, successor).changes) this.inheritSettings(action.thread, successor.thread)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private retry(row: Row) {
    this.db.prepare('UPDATE terminal_recovery SET retry=? WHERE target=? AND body=?')
      .run(this.now() + this.config.delay, row.target, row.body)
  }

  private remove(row: Row) {
    this.db.prepare('DELETE FROM terminal_recovery WHERE target=? AND body=? AND frozen=0').run(row.target, row.body)
  }

  private saveTask(target: SessionRef, checkpoint: TerminalCheckpoint, previous?: Row) {
    if (!checkpoint.failure || !checkpoint.task) return false
    const encoded = checkpoint.task.images ?? []
    let images: TerminalImage[] = []
    try {
      images = terminalImages(encoded.map((image, index) => ({
        name: '原图 ' + (index + 1), bytes: Buffer.from(image.slice(image.indexOf(',') + 1), 'base64'),
      })))
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
    }
    const task = images.length === encoded.length ? checkpoint.task : {
      ...checkpoint.task, request: checkpoint.task.request + '\n原图超出终端附件限制，请按现有上下文继续。',
    }
    const action = this.next({ ...checkpoint, task }, undefined, images.length)
    if (!action) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const written = previous ? this.replace(previous, action) : this.db.prepare(
        'INSERT INTO terminal_recovery (target,body) VALUES (?,?) ON CONFLICT DO NOTHING',
      ).run(target.id, JSON.stringify(action))
      if (written.changes) {
        this.db.prepare('DELETE FROM terminal_recovery_images WHERE target=?').run(target.id)
        const insert = this.db.prepare('INSERT INTO terminal_recovery_images VALUES (?,?,?,?,?)')
        images.forEach((image, slot) => insert.run(target.id, slot, image.name, image.digest, image.bytes))
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return true
  }

  review(target: SessionRef, id: string, delivered: boolean) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.row(target)
      const status = this.status(target)
      if (!row || status?.id !== id || status.state !== 'review') throw new ServiceError(409, '续流输入当前无法核对')
      const receipt = this.delivery.outcome(target, receiptId(id))
      if (receipt === 'sending') throw new ServiceError(409, '续流输入正在发送')
      if (receipt === 'uncertain') this.delivery.reconcile(target, receiptId(id), delivered)
      if (status.issue) {
        // Close a conflicting action after the operator classifies any in-flight write.
        this.db.prepare('DELETE FROM terminal_recovery WHERE target=? AND body=?').run(row.target, row.body)
      } else if (delivered) this.db.prepare('UPDATE terminal_recovery SET frozen=0,confirmed=1 WHERE target=? AND body=?')
        .run(row.target, row.body)
      else this.replace(row, { ...JSON.parse(row.body) as Action, id: randomUUID(), due: this.now() })
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async tick(targets: SessionRef[], signal?: AbortSignal) {
    for (const selected of targets) {
      if (signal?.aborted) return
      if (!this.config.enabled && !this.manualActive(selected)) continue
      await this.advance(targetOf(selected.id), signal)
    }
  }

  private next(checkpoint: TerminalCheckpoint, previous?: Action, imageCount = previous?.imageCount): Action | undefined {
    const { failure, task } = checkpoint
    const original = previous?.original ?? (task && safe(task.request, 6000))
    if (!failure || !original?.trim()) return
    const history = [previous?.context, task?.context].filter(Boolean).join('\n')
    const context = safe(imageCount ? history.replace(/\[Image #\d+\]/g, '') : history, 3600)
    const generation = previous?.generation ?? Number(previous?.phase === 'handoff')
    const attempt = afterFailure({ ...initialAttempt({ nativeId: checkpoint.thread }), retries: previous?.retries ?? 0, generation },
      failure.reason, this.now(), this.config.delay, this.config.limit)
    return { id: randomUUID(), phase: attempt.phase === 'handoff' ? 'renew' : 'resume', retries: attempt.retries,
      due: attempt.dueAt, thread: checkpoint.thread, offset: checkpoint.offset, failure: failure.id, original, context,
      ...(attempt.generation ? { generation: attempt.generation } : {}),
      ...(imageCount ? { imageCount } : {}) }
  }

  private async advance(target: SessionRef, signal?: AbortSignal) {
    const checkpoint = await this.live.checkpoint(target)
    if (!checkpoint || signal?.aborted) return
    const row = this.row(target)
    const ready = checkpoint.ready ?? checkpoint.idle
    if (!row) {
      if (ready && this.config.enabled) this.saveTask(target, checkpoint)
      return
    }
    if (row.frozen) return
    const action: Action = JSON.parse(row.body)
    const receipt = this.delivery.outcome(target, receiptId(action.id))
    if (receipt === 'sending') return
    const accepted = receipt === 'delivered' || receipt === 'uncertain' || !!row.confirmed
    const manual = action.manual
    if (manual && checkpoint.pid !== manual.pid) {
      this.freeze(row, action, '标签中的 Claude 进程已变化')
      return
    }
    if (checkpoint.thread !== action.thread) {
      if (action.phase === 'renew' && accepted) {
        // A populated successor may already belong to an operator's new turn.
        if (checkpoint.lastUser !== undefined || checkpoint.lastAssistant !== undefined) {
          if (manual) this.freeze(row, action, '新线程已有其他输入或回答')
          return
        }
        if (!ready) return
        if (receipt === 'uncertain') this.delivery.reconcile(target, receiptId(action.id), true)
        this.handoff(row, action, checkpoint)
      } else if (manual) this.freeze(row, action, '标签中的会话已变化')
      else if (!accepted) this.remove(row)
      return
    }
    let manualPath: string | undefined
    if (manual && (!accepted || action.phase === 'handoff')) {
      try { manualPath = await this.handoffFiles!.prepare(manual.document) }
      catch { this.freeze(row, action, '终端交接文件无法读取'); return }
    }
    const prompt = action.phase === 'renew' ? '/clear' : manualPath
      ? `换新：先读交接文件 ${JSON.stringify(manualPath)}，了解背景和进度。用一两句话说明接上了哪件事、还有什么没做完，然后等我的下一条指示。`
      : attemptPrompt({
      ...initialAttempt({ nativeId: action.thread }), phase: action.phase === 'handoff' ? 'handoff' : 'original',
      accepted: action.phase === 'resume', context: action.context,
    }, action.original).prompt
    const imageCount = action.phase === 'handoff' ? action.imageCount ?? 0 : 0
    if (accepted) {
      if (action.phase === 'renew') return
      const echo = row.echo_offset ?? await this.live.acknowledgedAt(action.thread, action.offset, prompt, imageCount)
      if (signal?.aborted) return
      const echoed = !!row.confirmed || echo !== undefined
      if (echo !== undefined && row.echo_offset === null) {
        const saved = this.db.prepare(`UPDATE terminal_recovery SET confirmed=1,echo_offset=?
          WHERE target=? AND body=? AND frozen=0`).run(echo, row.target, row.body)
        if (!saved.changes) return
      }
      if (receipt === 'uncertain') {
        if (!echoed) return
        this.delivery.reconcile(target, receiptId(action.id), true)
      }
      if (manual) {
        if (echoed) this.remove(row)
        return
      }
      if (!ready || (imageCount && !echoed)) return
      // Older receipts and manual confirmations can have only the submission offset.
      const responseAfter = echo ?? Math.max(action.offset - 1, row.confirmed ? checkpoint.lastUser ?? -1 : -1)
      if (checkpoint.failure && checkpoint.failure.id !== action.failure && checkpoint.failure.offset > responseAfter) {
        const next = this.next(checkpoint, action)
        if (next) this.replace(row, next)
      } else if (echoed && !checkpoint.failure && (checkpoint.lastAssistant ?? -1) > responseAfter) this.remove(row)
      return
    }
    if (manual && action.phase === 'renew' && checkpoint.offset !== action.offset) {
      this.freeze(row, action, '原线程在换新前新增了记录')
      return
    }
    if (!manual && (action.phase === 'resume' || action.phase === 'renew') && checkpoint.failure?.id !== action.failure) {
      if (!ready) return
      if (!this.saveTask(target, checkpoint, row)) this.remove(row)
      return
    }
    if (!ready || this.now() < Math.max(row.retry, action.due) || this.delivery.status(target) || signal?.aborted) return
    if (action.phase === 'handoff' && (checkpoint.lastUser !== undefined || checkpoint.lastAssistant !== undefined)) {
      if (manual) this.freeze(row, action, '新线程已有其他输入或回答')
      return
    }
    let input = action.phase === 'renew' ? { parts: ['/clear'], submit: true } : terminalWrite({ text: prompt }, false)
    if (imageCount) {
      try {
        const stored = this.db.prepare('SELECT name,bytes,digest FROM terminal_recovery_images WHERE target=? ORDER BY slot')
          .all(row.target) as unknown as { name: string; bytes: Uint8Array; digest: string }[]
        const images = terminalImages(stored)
        if (!this.imageFiles || images.length !== imageCount || images.some((image, index) => image.digest !== stored[index]?.digest)) {
          throw new Error('续流原图不可用')
        }
        input = await this.imageFiles.prepare(terminalImagePlan(prompt, images, true))
      } catch {
        this.retry(row)
        return
      }
    }
    try {
      await this.delivery.send(target, receiptId(action.id), input, current => {
        const stillCurrent = () => {
          const latest = this.row(target)
          return !signal?.aborted && latest?.body === row.body && !latest.frozen && current()
        }
        if (!stillCurrent()) return Promise.resolve(false)
        this.db.prepare('UPDATE terminal_recovery SET sent=? WHERE target=? AND body=?').run(this.now(), row.target, row.body)
        return this.live.write(target, input.parts, input.submit, stillCurrent, manual ? { ...checkpoint, unchanged: true } : checkpoint)
      })
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
      if (this.delivery.outcome(target, receiptId(action.id)) === 'retryable') {
        this.retry(row)
      }
    }
  }
}
