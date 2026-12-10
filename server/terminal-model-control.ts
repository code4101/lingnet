import type { DatabaseSync } from 'node:sqlite'
import type { TerminalModelControl } from '../src/domain.ts'
import type { LegacyTerminalItem } from './legacy-terminal-source.ts'

const fields = new Set(['permission_mode', 'model', 'effort', 'cwd', 'resource'])

export function terminalModelControl(value: unknown): TerminalModelControl | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const entries = Object.entries(value)
  if (!entries.length || entries.some(([key, option]) => !fields.has(key) || typeof option !== 'string' ||
    option.length > 4096 || /[\x00-\x1f\x7f]/.test(option))) return
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right))) as TerminalModelControl
}

export function legacyTerminalModelControl(item: LegacyTerminalItem) {
  const { row, images } = item
  if (row.kind === 'model' && !row.steer && !row.text && !images.length) return terminalModelControl(row.control)
}

export function terminalModelBaseline(db: DatabaseSync, thread: string): TerminalModelControl {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_terminal_model_settings'").get()) return {}
  const row = db.prepare('SELECT settings FROM legacy_terminal_model_settings WHERE thread=?').get(thread)
  if (!row) return {}
  const settings = terminalModelControl(JSON.parse(String(row.settings)))
  if (!settings) throw new Error('一代终端模型设置无效 ' + thread)
  return settings
}

export function projectTerminalModelSettings(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='terminal_model_settings'").get()) return []
  const applied = new Map<string, TerminalModelControl>()
  const order = db.prepare('PRAGMA table_info(terminal_queue_models)').all().some(column => column.name === 'applied_order')
  // Sequence is an insertion order. A paused tab can apply its control after a newer tab's control on the same thread.
  for (const row of db.prepare(`SELECT q.thread,m.settings FROM terminal_queue q JOIN terminal_queue_models m ON m.item=q.id
    WHERE q.state='done' AND q.thread IS NOT NULL ORDER BY ${order ? 'm.applied_order,q.seq' : 'q.seq'}`).iterate()) {
    const settings = terminalModelControl(JSON.parse(String(row.settings)))
    if (typeof row.thread !== 'string' || !/^[\w-]{1,80}$/.test(row.thread) || !settings) {
      throw new Error('终端模型设置回切证据不完整 ' + String(row.thread))
    }
    applied.set(row.thread, { ...applied.get(row.thread), ...settings })
  }
  const changes = db.prepare('SELECT thread,settings FROM terminal_model_settings ORDER BY thread').all().map(row => {
    const settings = terminalModelControl(JSON.parse(String(row.settings)))
    if (typeof row.thread !== 'string' || !settings ||
        JSON.stringify(settings) !== JSON.stringify(terminalModelControl(applied.get(row.thread)))) {
      throw new Error('终端模型设置回切证据不完整 ' + String(row.thread))
    }
    applied.delete(row.thread)
    const baseline = terminalModelBaseline(db, row.thread)
    const expected = Object.fromEntries(Object.entries(baseline).filter(([key]) => Object.hasOwn(settings, key)))
    return { session: row.thread, settings, expected }
  })
  if (applied.size) throw new Error('已执行的终端模型控制缺少会话设置')
  return changes
}
