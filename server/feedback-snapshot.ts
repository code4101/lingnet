import type { DatabaseSync } from 'node:sqlite'
import type { FeedbackSnapshot } from '../src/domain.ts'

export const feedbackContextLimit = 20_000
const contextKeys = ['prompt', 'prompt_mid', 'answer', 'answer_mid', 'previous_answer', 'previous_answer_mid',
  'next_prompt', 'next_prompt_mid', 'cwd'] as const

export function parseFeedbackSnapshot(value: unknown, role: FeedbackSnapshot['role']): FeedbackSnapshot | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Partial<FeedbackSnapshot>
  if (typeof row.text !== 'string' || (row.role !== undefined && row.role !== role)) return
  const snapshot: FeedbackSnapshot = { role, text: row.text }
  if (row.ts === null || Number.isFinite(row.ts)) snapshot.ts = row.ts
  for (const key of contextKeys) if (typeof row[key] === 'string') snapshot[key] = row[key]
  if (Array.isArray(row.tools) && row.tools.every(tool => typeof tool === 'string')) snapshot.tools = row.tools
  return snapshot
}

export function captureFeedbackSnapshot(db: DatabaseSync, session: string, id: string): FeedbackSnapshot | undefined {
  const fields = `seq,id,role,substr(text,1,${feedbackContextLimit}) AS text,created AS ts`
  type Row = { seq: number; id: string; role: FeedbackSnapshot['role']; text: string; ts: number }
  const subject = db.prepare(`SELECT ${fields} FROM messages WHERE session=? AND id=?`).get(session, id) as Row | undefined
  if (!subject) return
  const snapshot: FeedbackSnapshot = { role: subject.role, text: subject.text, ts: subject.ts }
  const prompt = db.prepare(`SELECT ${fields} FROM messages WHERE session=? AND role='user' AND seq<=?
    ORDER BY seq DESC LIMIT 1`).get(session, subject.seq) as Row | undefined
  const next = db.prepare(`SELECT ${fields} FROM messages WHERE session=? AND role='user' AND seq>?
    ORDER BY seq LIMIT 1`).get(session, subject.seq) as Row | undefined
  const before = prompt?.seq ?? subject.seq
  const final = db.prepare(`SELECT ${fields} FROM messages WHERE session=? AND role='assistant' AND seq>=? AND seq<?
    ORDER BY seq DESC LIMIT 1`).get(session, before, next?.seq ?? Number.MAX_SAFE_INTEGER) as Row | undefined
  const previous = db.prepare(`SELECT ${fields} FROM messages WHERE session=? AND role='assistant' AND seq<?
    ORDER BY seq DESC LIMIT 1`).get(session, before) as Row | undefined
  if (prompt) { snapshot.prompt = prompt.text; snapshot.prompt_mid = prompt.id }
  if (final && final.id !== id) { snapshot.answer = final.text; snapshot.answer_mid = final.id }
  if (previous) { snapshot.previous_answer = previous.text; snapshot.previous_answer_mid = previous.id }
  if (next) { snapshot.next_prompt = next.text; snapshot.next_prompt_mid = next.id }
  const cwd = db.prepare('SELECT cwd FROM session_locations WHERE session=?').get(session)?.cwd
  if (typeof cwd === 'string') snapshot.cwd = cwd
  const activity = db.prepare('SELECT activity FROM message_activity WHERE id=?').get(prompt?.id ?? id)?.activity
  if (typeof activity === 'string') snapshot.tools = [...new Set((JSON.parse(activity) as { name: string }[]).map(tool => tool.name))].sort()
  return snapshot
}
