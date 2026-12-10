import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { keyOf, type SessionRef, type TerminalDeliveryState } from '../src/domain.ts'
import { ServiceError } from './service-error.ts'

const keys = new Map(Object.entries({
  enter: '\r', esc: '\x1b', tab: '\t', 'shift-tab': '\x1b[Z', up: '\x1b[A', down: '\x1b[B',
  left: '\x1b[D', right: '\x1b[C', 'ctrl-c': '\x03', backspace: '\x7f',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, digit) => [String(digit), String(digit)])),
}))
const attemptWindow = 60_000
const writeWindow = 22_000 // Covers the bounded AppleScript subprocess and its teardown.
type State = 'sending' | 'delivered' | 'retryable' | 'uncertain'
type Receipt = { id: string; fingerprint: string; state: State; deadline: number }

export type TerminalWrite = { parts: string[]; submit: boolean; intent?: string }
export const bracketedPaste = (text: string) => '\x1b[200~' + text + '\x1b[201~'

export function terminalRequestId(value: unknown) {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) throw new ServiceError(400, '终端请求编号无效')
  return value
}

export function terminalWrite(data: unknown, key: boolean): TerminalWrite {
  const body = data as { parts?: unknown; text?: unknown; submit?: unknown; key?: unknown } | null
  if (key) {
    const bytes = typeof body?.key === 'string' ? keys.get(body.key) : undefined
    if (!bytes) throw new ServiceError(422, '不支持的终端按键')
    return { parts: [bytes], submit: false }
  }
  if (!body || (body.submit !== undefined && typeof body.submit !== 'boolean') ||
    (body.parts !== undefined && (!Array.isArray(body.parts) || body.parts.length > 8)) ||
    (body.text !== undefined && typeof body.text !== 'string')) throw new ServiceError(400, '终端输入无效')
  const text = (Array.isArray(body.parts) && body.parts.length ? body.parts.map(part => part?.text) : [body.text ?? ''])
  const chunks = text.map(part => {
    if (typeof part !== 'string') throw new ServiceError(422, '终端输入须为文本')
    const normalized = part.replace(/\r\n/g, '\n')
    if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) throw new ServiceError(422, '终端文本包含控制字符')
    return normalized
  }).filter(Boolean)
  if (Buffer.byteLength(chunks.join('')) > 32_000) throw new ServiceError(422, '终端文本超出上限')
  const submit = body.submit !== false
  if (!chunks.length && !submit) throw new ServiceError(422, '终端输入为空')
  return { parts: chunks.map(bracketedPaste), submit }
}

/** Claim once in SQLite before AppleScript can write to an external terminal. */
export class TerminalDelivery {
  private readonly db: DatabaseSync
  private readonly now: () => number

  constructor(db: DatabaseSync, now = Date.now) {
    this.db = db
    this.now = now
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_deliveries (
        id TEXT PRIMARY KEY, target TEXT NOT NULL, fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('sending','delivered','retryable','uncertain')),
        deadline INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS terminal_delivery_active
        ON terminal_deliveries (target) WHERE state IN ('sending','uncertain');`)
  }

  status(target: SessionRef): TerminalDeliveryState | null {
    const receipt = this.db.prepare(`SELECT id,state,deadline FROM terminal_deliveries
      WHERE target=? AND state IN ('sending','uncertain')`).get(keyOf(target)) as Receipt | undefined
    if (!receipt) return null
    return { id: receipt.id, state: receipt.state === 'sending' && receipt.deadline > this.now() ? 'sending' : 'uncertain' }
  }

  outcome(target: SessionRef, id: string): State | undefined {
    const receipt = this.db.prepare('SELECT state,deadline FROM terminal_deliveries WHERE target=? AND id=?')
      .get(keyOf(target), id) as Pick<Receipt, 'state' | 'deadline'> | undefined
    if (receipt?.state === 'sending' && receipt.deadline <= this.now()) return 'uncertain'
    return receipt?.state
  }

  reconcile(target: SessionRef, id: string, delivered: boolean) {
    const state = delivered ? 'delivered' : 'retryable'
    const result = this.db.prepare(`UPDATE terminal_deliveries SET state=?,deadline=0 WHERE id=? AND target=?
      AND (state='uncertain' OR (state='sending' AND deadline<=?) OR state=?)`).run(state, id, keyOf(target), this.now(), state)
    if (!result.changes) throw new ServiceError(409, '此终端输入当前无法核对')
  }

  async send(target: SessionRef, id: string, input: TerminalWrite, write: (current: () => boolean) => Promise<boolean>) {
    const key = keyOf(target)
    const fingerprint = createHash('sha256').update(JSON.stringify(input.intent === undefined
      ? input : { intent: input.intent, submit: input.submit })).digest('hex')
    const deadline = this.now() + attemptWindow
    const claimed = this.db.prepare(`INSERT INTO terminal_deliveries (id,target,fingerprint,state,deadline)
      SELECT ?,?,?,'sending',? WHERE NOT EXISTS (
        SELECT 1 FROM terminal_deliveries WHERE target=? AND state IN ('sending','uncertain')
      )
      ON CONFLICT(id) DO UPDATE SET state='sending',deadline=excluded.deadline
      WHERE terminal_deliveries.state='retryable' AND terminal_deliveries.target=excluded.target
        AND terminal_deliveries.fingerprint=excluded.fingerprint RETURNING id`).get(id, key, fingerprint, deadline, key)
    if (!claimed) {
      const prior = this.db.prepare('SELECT target,fingerprint,state FROM terminal_deliveries WHERE id=?').get(id)
      if (prior && (prior.target !== key || prior.fingerprint !== fingerprint)) {
        throw new ServiceError(409, '终端请求编号已用于其他输入')
      }
      if (prior?.state === 'delivered') return
      throw new ServiceError(409, '标签有输入在发送或待核对')
    }
    const current = () => this.now() + writeWindow < deadline && !!this.db.prepare(`SELECT 1 FROM terminal_deliveries
      WHERE id=? AND state='sending' AND deadline=?`).get(id, deadline)
    const settle = (state: State) => !!this.db.prepare(`UPDATE terminal_deliveries SET state=?,deadline=0
      WHERE id=? AND state='sending' AND deadline=?`).run(state, id, deadline).changes
    let sent: boolean
    try { sent = await write(current) }
    catch {
      settle('uncertain')
      throw new ServiceError(409, '终端送达情况未知，请核对屏幕')
    }
    if (!settle(sent ? 'delivered' : 'retryable')) throw new ServiceError(409, '终端输入已进入核对')
    if (!sent) throw new ServiceError(409, 'Claude 已离开对应的前台标签，输入未送达')
  }
}
