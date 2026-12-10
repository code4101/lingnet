import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { catalogObject as object } from './catalog-process.ts'
import type { LegacyOriginalInput, LegacyResumeLineage } from './legacy-codex-evidence.ts'
import { evidenceRows, isolatedEvidenceHome, matchesLegacyPeerPrompt, type EvidenceRow, type LegacyNativeEvidence } from './legacy-native-evidence.ts'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const transcriptLimit = 256 * 1024 * 1024

export async function readLegacyClaudeThreads<T>(source: string, destination: string, settings: NodeJS.ProcessEnv,
  inspect: (read: (thread: string) => Promise<Buffer>) => Promise<T>): Promise<T> {
  const home = await isolatedEvidenceHome(settings.LINGNET_CLAUDE_HOME, source, destination)
  const projects = join(home, 'projects')
  if (!(await lstat(projects)).isDirectory() || await realpath(projects) !== projects) throw new Error('Claude Code 原生记录目录无效')
  const folders = (await readdir(projects, { withFileTypes: true })).filter(entry => entry.isDirectory())
  return inspect(async thread => {
    if (!uuid.test(thread)) throw new Error('Claude Code 原生会话编号无效')
    const matches: string[] = []
    for (const folder of folders) {
      const path = join(projects, folder.name, thread + '.jsonl')
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!info) continue
      if (!info.isFile() || await realpath(path) !== path) throw new Error('Claude Code 原生记录路径无效')
      matches.push(path)
    }
    if (matches.length !== 1) throw new Error('Claude Code 原生记录缺失或重复')
    const file = await open(matches[0]!, 'r')
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > transcriptLimit) throw new Error('Claude Code 原生记录超出核验范围')
      const buffer = Buffer.alloc(info.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      const after = await file.stat()
      if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('Claude Code 原生记录仍在写入')
      return buffer
    } finally { await file.close() }
  })
}

function promptContent(content: unknown) {
  if (typeof content === 'string') return content
  const blocks = evidenceRows(content)
  if (blocks.length === 1 && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string') return blocks[0].text
}

function isHumanInput(record: EvidenceRow) {
  const message = object(record.message)
  if (record.type !== 'user' || message.role !== 'user' || record.isMeta || record.isCompactSummary) return false
  const blocks = evidenceRows(message.content)
  return !blocks.length || blocks.some(block => block.type !== 'tool_result')
}

function isHumanCommand(record: EvidenceRow) {
  const attachment = object(record.attachment)
  const origin = object(attachment.origin)
  return record.type === 'attachment' && attachment.type === 'queued_command' && (!origin.kind || origin.kind === 'human')
}

function claudeTimestamp(record: EvidenceRow) {
  return typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
}

function* claudeRecords(transcript: Buffer) {
  for (const line of transcript.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    try { yield object(JSON.parse(line)) } catch { yield undefined; return }
  }
}

const isClaudeMessage = (record: EvidenceRow) => record.type === 'user' || record.type === 'assistant' || record.type === 'attachment'
const belongsToClaudeThread = (record: EvidenceRow, nativeId: string) =>
  record.sessionId === nativeId && typeof record.uuid === 'string' && uuid.test(record.uuid)

function claudeFinal(lastAssistant: EvidenceRow | undefined) {
  const message = object(lastAssistant?.message)
  const final = !lastAssistant?.isApiErrorMessage && message.role === 'assistant' && message.stop_reason === 'end_turn'
    ? evidenceRows(message.content).findLast(block => block.type === 'text' && typeof block.text === 'string')?.text
    : undefined
  if (typeof final === 'string' && final.trim()) return final
}

function matchClaudeLineage(transcript: Buffer, nativeId: string, earliest: number, matches: (prompt: string) => boolean,
  matchesLineage: LegacyResumeLineage, original?: LegacyOriginalInput): LegacyNativeEvidence | undefined {
  const inputs: { prompt: string; timestamp: number }[] = []
  const seen = new Set<unknown>()
  let head: unknown
  let latestTimestamp = 0
  let lastAssistant: EvidenceRow | undefined
  for (const record of claudeRecords(transcript)) {
    if (!record) return
    if (record.isSidechain) {
      if (head && (isHumanInput(record) || isHumanCommand(record))) return
      continue
    }
    const isMessage = isClaudeMessage(record)
    if (isMessage && !record.isCompactSummary && !belongsToClaudeThread(record, nativeId)) return
    if (!head) {
      if (!isHumanInput(record)) continue
      const content = object(record.message).content
      const prompt = original ? (original.matches(content) ? original.prompt : undefined) : promptContent(content)
      const timestamp = claudeTimestamp(record)
      if (!(timestamp >= earliest) || prompt === undefined || !matches(prompt)) continue
      if (record.logicalParentUuid || record.uuid === record.parentUuid) return
      inputs.push({ prompt, timestamp })
      latestTimestamp = timestamp
      seen.add(record.parentUuid)
    } else {
      if (record.isCompactSummary || record.subtype === 'compact_boundary' || record.logicalParentUuid || isHumanCommand(record)) return
      if (!isMessage && !(record.type === 'system' && record.parentUuid != null)) continue
      // A JSONL transcript can contain siblings. Require the main-chain head to advance without branching.
      if (!belongsToClaudeThread(record, nativeId) || record.parentUuid !== head || seen.has(record.uuid)) return
      if (record.type === 'user' && object(record.message).role !== 'user') return
      const timestamp = claudeTimestamp(record)
      if (isHumanInput(record)) {
        const prompt = promptContent(object(record.message).content)
        if (prompt === undefined || !(timestamp > inputs.at(-1)!.timestamp && timestamp >= latestTimestamp)) return
        inputs.push({ prompt, timestamp })
        lastAssistant = undefined
      } else if (record.type === 'assistant' && !record.isMeta) lastAssistant = record
      if (Number.isFinite(timestamp)) latestTimestamp = Math.max(latestTimestamp, timestamp)
    }
    seen.add(record.uuid)
    head = record.uuid
  }
  if (!inputs.length || !matchesLineage(inputs)) return
  const final = claudeFinal(lastAssistant)
  return { nativeId, ...(final === undefined ? {} : { final }) }
}

export function matchLegacyClaudeEvidence(row: EvidenceRow, priorThread: unknown, nativeId: string, transcript: Buffer,
  merges: readonly { id: string; prompt: string }[] = [], matches = (prompt: string) => matchesLegacyPeerPrompt(prompt, row, false) ||
    (priorThread === nativeId && matchesLegacyPeerPrompt(prompt, row, true)),
  matchesLineage?: LegacyResumeLineage, original?: LegacyOriginalInput): LegacyNativeEvidence | undefined {
  if (!uuid.test(nativeId) || typeof row.started_at !== 'number' || !Number.isFinite(row.started_at) || row.started_at <= 0 ||
    transcript.at(-1) !== 10) return
  const earliest = Math.floor(row.started_at * 1000)
  if (matchesLineage) return matchClaudeLineage(transcript, nativeId, earliest, matches, matchesLineage, original)
  let user: EvidenceRow | undefined
  let lastAssistant: EvidenceRow | undefined
  let matched = 0
  const chain = new Set<unknown>()
  for (const record of claudeRecords(transcript)) {
    if (!record) return
    if (record.isSidechain || record.isCompactSummary || !isClaudeMessage(record)) continue
    if (!belongsToClaudeThread(record, nativeId)) return
    // Claude inserts environment and prompt-snapshot records between user and assistant messages.
    if (record.type === 'attachment') {
      const attachment = object(record.attachment)
      if (isHumanCommand(record)) {
        const expected = merges[matched]
        // Only a linked native attachment counts. The archive's "merged" status is just a send intent.
        if (user && expected && object(lastAssistant?.message).stop_reason !== 'end_turn' &&
          chain.has(record.parentUuid) && !chain.has(record.uuid) &&
          promptContent(attachment.prompt) === expected.prompt) {
          // A later assistant on a sibling branch did not receive this attachment.
          chain.clear()
          chain.add(record.uuid)
          matched++
        } else {
          user = undefined
          chain.clear()
          matched = 0
        }
        lastAssistant = undefined
      } else if (chain.has(record.parentUuid)) chain.add(record.uuid)
      continue
    }
    if (record.isMeta) continue
    if (isHumanInput(record)) {
      user = record
      chain.clear()
      chain.add(record.uuid)
      lastAssistant = undefined
      matched = 0
      continue
    }
    if (!chain.has(record.parentUuid)) {
      if (record.type === 'assistant') lastAssistant = undefined
      continue
    }
    chain.add(record.uuid)
    if (record.type === 'assistant') lastAssistant = record
  }
  if (!user || matched !== merges.length || !(claudeTimestamp(user) >= earliest)) return
  const prompt = promptContent(object(user.message).content)
  if (prompt === undefined || !matches(prompt)) return
  const final = claudeFinal(lastAssistant)
  return { nativeId, ...(final === undefined ? {} : { final }),
    ...(matched ? { mergedTurns: merges.map(merge => merge.id) } : {}) }
}
