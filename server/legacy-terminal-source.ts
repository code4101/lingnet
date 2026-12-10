import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { taskExportRows } from './legacy-peer-task-stream.ts'
import { legacySnapshotCommand } from './legacy-snapshot-command.ts'
import { legacyTerminalModelControl, terminalModelControl } from './terminal-model-control.ts'
import { terminalPlanSettings, type TerminalPlanSettings } from './terminal-queue-plans.ts'
import type { TerminalModelControl } from '../src/domain.ts'

const format = 'lingnet-terminal-outbox-v1'
const hex = (value: unknown, length: number) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)
const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(value)
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const error = () => new Error('一代终端队列快照内容或顺序无效')
const unsettledStates = new Set(['pending', 'failed', 'sending', 'sent', 'uncertain'])
const deliveryStates = new Set(['pending', 'done', 'failed', 'uncertain'])
const unavailableImages = new Set(['unavailable', 'outside', 'oversized', 'changed'])

export interface LegacyTerminalItem {
  type: 'item'
  row: Record<string, unknown>
  paused: boolean
  images: Record<string, unknown>[]
  receipt: Record<string, unknown> | null
  delivery: Record<string, unknown> | null
  comments: Record<string, unknown>[]
}

interface TerminalSourceHeader { type: 'header'; format: typeof format; node: string; copyId: string }
interface TerminalSourceSettings { type: 'settings'; session: string; settings: TerminalModelControl }
interface TerminalSourcePlan { type: 'autoplan'; session: string; settings: TerminalPlanSettings }
export interface TerminalSourceSeal { node: string; copyId: string; items: number; waitingReview: number; sha256: string }

function readItem(input: unknown): LegacyTerminalItem {
  if (!object(input) || input.type !== 'item' || !object(input.row)) throw error()
  const row = input.row
  if (row.channel !== 'terminal' ||
      !id(row.id) || !id(row.ai) || !id(row.session_id) || !id(row.request_id) ||
      typeof row.text !== 'string' || typeof row.kind !== 'string' ||
      typeof row.steer !== 'boolean' || typeof row.editing !== 'boolean' ||
      !unsettledStates.has(String(row.state)) || !Number.isSafeInteger(row.record_offset) || Number(row.record_offset) < 0 ||
      !Number.isFinite(row.sent_at) || Number(row.sent_at) < 0 || !object(row.control) || !object(row.options) ||
      !Array.isArray(row.attachments) || typeof input.paused !== 'boolean' ||
      !Array.isArray(input.images) || input.images.length !== row.attachments.length ||
      !Array.isArray(input.comments) || input.comments.some(comment => !object(comment) || comment.outbox_id !== row.id) ||
      (input.delivery !== null && (!object(input.delivery) || !deliveryStates.has(String(input.delivery.status)) ||
        !hex(input.delivery.fingerprint, 64))) ||
      (input.receipt !== null && (!object(input.receipt) || input.receipt.id !== row.id ||
        input.receipt.ai !== row.ai || input.receipt.channel !== 'terminal' || !id(input.receipt.session_id)))) throw error()
  const attachments = row.attachments
  let bytes = 0
  for (const [index, image] of input.images.entries()) {
    if (!object(image) || !object(attachments[index])) throw error()
    if (unavailableImages.has(String(image.status))) continue
    if (image.status !== 'captured' || typeof image.base64 !== 'string' ||
        image.base64.length > Math.ceil(5 * 1024 ** 2 / 3) * 4 || !hex(image.sha256, 64)) throw error()
    const data = Buffer.from(image.base64, 'base64')
    bytes += data.length
    if (data.toString('base64') !== image.base64 || data.length !== image.size || data.length > 5 * 1024 ** 2 ||
        bytes > 16 * 1024 ** 2 ||
        (attachments[index].size !== undefined && attachments[index].size !== null && attachments[index].size !== image.size) ||
        createHash('sha256').update(data).digest('hex') !== image.sha256) throw error()
  }
  return input as unknown as LegacyTerminalItem
}

export function legacyTerminalMayHaveDelivered(item: LegacyTerminalItem) {
  return Number(item.row.sent_at) > 0 || ['sending', 'sent', 'uncertain'].includes(String(item.row.state)) ||
    (item.delivery !== null ? item.delivery.status !== 'failed' : Number(item.row.record_offset) > 0)
}

export function legacyTerminalPauseAt(item: LegacyTerminalItem) {
  const { row } = item
  if (row.kind !== 'pause' || row.steer || !object(row.control) || Object.keys(row.control).some(key => key !== 'resume_at')) return
  const resume = row.control.resume_at ?? 0
  if (typeof resume === 'number' && Number.isFinite(resume) && resume >= 0 && resume * 1000 <= 8.64e15) {
    return Math.round(resume * 1000)
  }
}

export function legacyTerminalRequiresReview(item: LegacyTerminalItem, allowModel = false) {
  const { row, delivery, receipt, images } = item
  return row.ai !== 'claude-code' || (row.kind !== 'message' && legacyTerminalPauseAt(item) === undefined &&
    !(allowModel && legacyTerminalModelControl(item))) || row.editing ||
    legacyTerminalMayHaveDelivered(item) || (!delivery && row.state === 'failed') || receipt?.request_id !== row.request_id ||
    images.some(image => image.status !== 'captured' || image.size === 0)
}

function readSettings(input: Record<string, unknown>): TerminalSourceSettings {
  const settings = terminalModelControl(input.settings)
  if (input.type !== 'settings' || typeof input.session !== 'string' || !/^[a-z0-9][\w-]{0,79}$/i.test(input.session) || !settings) throw error()
  return { type: 'settings', session: input.session, settings }
}

function readPlan(frame: Record<string, unknown>): TerminalSourcePlan {
  const settings = terminalPlanSettings(frame.settings)
  if (frame.type !== 'autoplan' || typeof frame.session !== 'string' || !/^[a-z0-9][\w-]{0,79}$/i.test(frame.session) || !settings) throw error()
  return { type: 'autoplan', session: frame.session, settings }
}

function summarize(header: TerminalSourceHeader, items: LegacyTerminalItem[], settings: TerminalSourceSettings[], plans: TerminalSourcePlan[]): TerminalSourceSeal {
  const hash = createHash('sha256')
  hash.update(JSON.stringify(header) + '\n')
  const unique = new Set<unknown>()
  const pauses = new Map<string, boolean>()
  let waitingReview = 0, bytes = 0
  for (const item of items) {
    const scope = item.row.ai + '/' + item.row.session_id
    if (unique.has(item.row.id) || (pauses.has(scope) && pauses.get(scope) !== item.paused)) throw error()
    unique.add(item.row.id)
    pauses.set(scope, item.paused)
    const line = JSON.stringify(item) + '\n'
    bytes += Buffer.byteLength(line)
    if (bytes > 256 * 1024 ** 2) throw error()
    hash.update(line)
    if (legacyTerminalRequiresReview(item)) waitingReview++
  }
  for (const frames of [settings, plans]) {
    let prior = ''
    for (const item of frames) {
      if (item.session <= prior) throw error()
      prior = item.session
      const line = JSON.stringify(item) + '\n'
      bytes += Buffer.byteLength(line)
      if (bytes > 256 * 1024 ** 2) throw error()
      hash.update(line)
    }
  }
  hash.update(JSON.stringify({ type: 'end', items: items.length }) + '\n')
  return { node: header.node, copyId: header.copyId, items: items.length, waitingReview, sha256: hash.digest('hex') }
}

export async function readLegacyTerminalStream(stream: ReadableStream<Uint8Array>, node: string, copyId: string) {
  const header: TerminalSourceHeader = { type: 'header', format, node, copyId }
  const items: LegacyTerminalItem[] = []
  const settings: TerminalSourceSettings[] = []
  const plans: TerminalSourcePlan[] = []
  let first = true, ended = false, bytes = 0
  for await (const value of taskExportRows(stream, '一代终端队列快照')) {
    if (ended || !object(value)) throw error()
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1
    if (bytes > 256 * 1024 ** 2 || items.length > 10_000 || settings.length > 10_000 || plans.length > 10_000) throw error()
    if (first) {
      if (value.type !== header.type || value.format !== format || !id(value.node) || !hex(value.copyId, 32) ||
          value.node !== node || value.copyId !== copyId) throw error()
      first = false
    } else if (value.type === 'end') {
      if (value.items !== items.length) throw error()
      ended = true
    } else if (value.type === 'autoplan') plans.push(readPlan(value))
    else if (value.type === 'settings' && !plans.length) settings.push(readSettings(value))
    else {
      if (settings.length || plans.length) throw error()
      items.push(readItem(value))
    }
  }
  if (!ended) throw error()
  return { header, items, settings, plans, seal: summarize(header, items, settings, plans) }
}

export type LegacyTerminalSource = (node: string, copyId: string) => ReturnType<typeof readLegacyTerminalStream>
export function legacyTerminalSource(python: string, dataDir: string): LegacyTerminalSource {
  const run = legacySnapshotCommand(python, dataDir, 'export-terminal-outbox', '一代终端队列快照')
  return (node, copyId) => run(null, stream => readLegacyTerminalStream(stream, node, copyId))
}

/** Retain exact source evidence even when a thread has no addressable local terminal. */
export function stageLegacyTerminalOutbox(database: string, snapshot: Awaited<ReturnType<LegacyTerminalSource>>) {
  const db = new DatabaseSync(database)
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec(`CREATE TABLE legacy_terminal_outbox_source (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), node TEXT NOT NULL, copy_id TEXT NOT NULL
    ); CREATE TABLE legacy_terminal_outbox_items (
      seq INTEGER PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload))
    );`)
    db.prepare('INSERT INTO legacy_terminal_outbox_source VALUES (1,?,?)').run(snapshot.header.node, snapshot.header.copyId)
    const add = db.prepare('INSERT INTO legacy_terminal_outbox_items VALUES (?,?)')
    snapshot.items.forEach((item, index) => add.run(index + 1, JSON.stringify(item)))
    if (snapshot.settings.length) {
      db.exec(`CREATE TABLE legacy_terminal_model_settings (
        thread TEXT PRIMARY KEY, settings TEXT NOT NULL CHECK(json_valid(settings))
      )`)
      const addSettings = db.prepare('INSERT INTO legacy_terminal_model_settings VALUES (?,?)')
      for (const item of snapshot.settings) addSettings.run(item.session, JSON.stringify(item.settings))
    }
    if (snapshot.plans.length) {
      db.exec('CREATE TABLE legacy_terminal_autoplan (thread TEXT PRIMARY KEY, settings TEXT NOT NULL CHECK(json_valid(settings)))')
      const addPlan = db.prepare('INSERT INTO legacy_terminal_autoplan VALUES (?,?)')
      for (const plan of snapshot.plans) addPlan.run(plan.session, JSON.stringify(plan.settings))
    }
    db.exec('COMMIT')
  } finally { db.close() }
}

export function legacyTerminalOutboxSeal(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_terminal_outbox_source'").get()) return
  const head = db.prepare('SELECT node,copy_id FROM legacy_terminal_outbox_source WHERE singleton=1').get()
  if (!head || typeof head.node !== 'string' || typeof head.copy_id !== 'string' ||
      !id(head.node) || !hex(head.copy_id, 32)) throw error()
  const items: LegacyTerminalItem[] = []
  for (const row of db.prepare('SELECT seq,payload FROM legacy_terminal_outbox_items ORDER BY seq').iterate()) {
    if (row.seq !== items.length + 1 || typeof row.payload !== 'string' || items.length >= 10_000) throw error()
    items.push(readItem(JSON.parse(row.payload)))
  }
  const settings = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_terminal_model_settings'").get()
    ? db.prepare('SELECT thread,settings FROM legacy_terminal_model_settings ORDER BY thread').all().map(row =>
        readSettings({ type: 'settings', session: row.thread, settings: JSON.parse(String(row.settings)) })) : []
  const plans = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_terminal_autoplan'").get()
    ? db.prepare('SELECT thread,settings FROM legacy_terminal_autoplan ORDER BY thread').all().map(row =>
        readPlan({ type: 'autoplan', session: row.thread, settings: JSON.parse(String(row.settings)) })) : []
  if (settings.length > 10_000 || plans.length > 10_000) throw error()
  return summarize({ type: 'header', format, node: head.node, copyId: head.copy_id }, items, settings, plans)
}

export function legacyTerminalItems(db: DatabaseSync, session: string) {
  return db.prepare(`SELECT payload FROM legacy_terminal_outbox_items
    WHERE json_extract(payload,'$.row.ai')='claude-code'
    AND json_extract(payload,'$.row.session_id')=? ORDER BY seq`).all(session)
    .map(({ payload }) => readItem(JSON.parse(String(payload))))
}
