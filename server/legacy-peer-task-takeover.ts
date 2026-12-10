import { lstat, mkdir, mkdtempDisposable, readFile, realpath, rename } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { harnesses, type Harness, type SessionRef } from '../src/domain.ts'
import { openLegacyPeerTasks } from './legacy-peer-tasks.ts'
import { writeCandidate } from './legacy-stage.ts'
import { publicPeerTaskTurn } from './peer-task-archive.ts'
import { legacyPeerTaskSelection, type LegacyPeerTakeover, type PeerTaskAdmission } from './peer-task-queue.ts'
import { Repository } from './repository.ts'
import { databaseName, workspaceFileDigest } from './storage-snapshot.ts'
import { matchLegacyCodexEvidence, readLegacyCodexThreads } from './legacy-codex-evidence.ts'
import { matchLegacyClaudeEvidence, readLegacyClaudeThreads } from './legacy-claude-evidence.ts'
import { legacyNativeBindings, legacyPeerMergePrompt, type LegacyNativeEvidence } from './legacy-native-evidence.ts'
import { initialAttempt } from './native-recovery.ts'
import { auditPeerTakeoverProjection } from './legacy-peer-takeover-audit.ts'
import { auditStoppedNativeThreads, stageStoppedNativeThreads, type HostedThreadBinding } from './legacy-hosted-threads.ts'
import { offlineClaudeArchives } from './claude-archive-catalog.ts'

const manifestName = 'legacy-peer-takeover.json'
const format = 'lingnet-legacy-peer-takeover-v1'

const text = (value: unknown) => typeof value === 'string' ? value : ''
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const timestamp = (seconds: unknown) => Math.round(Number(seconds) * 1000)

type ArchiveSession = ReturnType<Awaited<ReturnType<typeof openLegacyPeerTasks>>['session']>

type NativeBindings = Partial<Record<'codex' | 'claude-code', string>>
type ArchiveTurn = ArchiveSession['turns'][number]

// Old LingNet persists an empty JSON object until a turn writes a report.
const withoutReport = (value: unknown) => value === null ||
  (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)

function waitingMerge(row: ArchiveTurn) {
  return row.status === 'running' && row.stage === 'running' && row.stage_label === '已并入正在执行的一轮' &&
    typeof row.started_at === 'number' && row.heartbeat_at === row.started_at &&
    row.finished_at === null && withoutReport(row.result_report) && row.error_message === null
}

function eligibleLiveMerges(parent: ArchiveTurn, children: ArchiveTurn[], session: ArchiveSession) {
  if (!children.length) return true
  const started = parent.started_at
  if (parent.runtime !== 'claude-code' || typeof started !== 'number' ||
    typeof parent.created_at !== 'number' || parent.created_at > started) return false
  const linkedParents = new Set(session.turns.map(row => text(object(row.context).merged_into)))
  return children.every(child => waitingMerge(child) && child.runtime === parent.runtime && child.model === parent.model &&
    typeof child.created_at === 'number' && typeof child.started_at === 'number' &&
    child.created_at >= started && child.started_at >= child.created_at && !linkedParents.has(child.id))
}

function settledMerge(child: ArchiveTurn, parent: ArchiveTurn | undefined) {
  if (!parent || parent === child || parent.session_id !== child.session_id ||
    Object.hasOwn(object(parent.context), 'merged_into') || parent.runtime !== child.runtime || parent.model !== child.model ||
    (parent.status !== 'completed' && parent.status !== 'failed') || parent.stage !== parent.status ||
    typeof parent.started_at !== 'number' || typeof parent.finished_at !== 'number' ||
    typeof child.created_at !== 'number' || typeof child.started_at !== 'number' || typeof child.updated_at !== 'number' ||
    parent.started_at > child.created_at || child.created_at > child.started_at || child.started_at > parent.finished_at ||
    parent.heartbeat_at !== parent.finished_at || typeof object(parent.result_report).final_message !== 'string' ||
    typeof parent.stage_label !== 'string' || !parent.stage_label) return
  const stageLabel = '随并入的一轮' + parent.stage_label
  if (waitingMerge(child)) {
    // Old LingNet writes the primary result before copying it to each merged receipt.
    return { ...child, status: parent.status, stage: parent.stage, stage_label: stageLabel, result_report: parent.result_report,
      error_message: parent.error_message, heartbeat_at: parent.finished_at, finished_at: parent.finished_at,
      updated_at: Math.max(child.updated_at, parent.finished_at) }
  }
  if (child.status === parent.status && child.stage === parent.stage && child.stage_label === stageLabel &&
    child.finished_at === parent.finished_at && child.heartbeat_at === parent.heartbeat_at &&
    child.error_message === parent.error_message && isDeepStrictEqual(child.result_report, parent.result_report)) return child
}

function planSession(selected: ArchiveSession, evidence: ReadonlyMap<string, LegacyNativeEvidence>): LegacyPeerTakeover {
  const threads: LegacyPeerTakeover['threads'] = {}
  const byId = new Map(selected.turns.map(turn => [turn.id, turn]))
  const turns: LegacyPeerTakeover['turns'] = selected.turns.map(original => {
    const parent = text(object(original.context).merged_into)
    const shared = settledMerge(original, byId.get(parent))
    const merge = evidence.get(parent)?.mergedTurns?.includes(original.id)
      ? { parent, prompt: legacyPeerMergePrompt(original) } : undefined
    const row = shared ?? original
    const context = object(row.context)
    const status = row.status
    const terminal = status === 'completed' || status === 'failed'
    const { runtime, model, runnable } = legacyPeerTaskSelection(row)
    const checkpoint = evidence.get(row.id)
    const unstarted = runnable && status === 'pending' && row.stage === 'pending' && row.started_at === null && row.finished_at === null &&
      row.heartbeat_at === null && withoutReport(row.result_report) && row.error_message === null &&
      !Object.hasOwn(context, '_lingnet_resumes') && !Object.hasOwn(context, 'merged_into')
    const attempt = checkpoint && { ...initialAttempt({ nativeId: checkpoint.nativeId }), accepted: true, toolApprovals: false,
      ...(checkpoint.mergedTurns?.length ? { restoreQueuedGuidance: true } : {}),
      ...(checkpoint.final === undefined ? {} : { final: { text: checkpoint.final, model: model ?? (runtime === 'claude-code' ? 'Claude Code' : 'Codex'), nativeId: checkpoint.nativeId } }) }
    return { id: row.id, runtime: runtime ?? 'codex', model, requestId: text(context.request_id) || null, created: timestamp(row.created_at),
      started: typeof row.started_at === 'number' ? timestamp(row.started_at) : null,
      state: terminal ? status : merge ? 'merged' : unstarted || attempt ? 'pending' : 'uncertain', snapshot: publicPeerTaskTurn(row),
      attempt, sharedReply: !!shared, merge }
  })
  for (const runtime of harnesses) {
    const native = object(selected.runtime_threads)[runtime]
    if (typeof native === 'string' && /^[a-z0-9][\w-]{1,99}$/i.test(native) &&
      turns.some(turn => turn.snapshot.runtime === runtime && turn.state === 'completed')) threads[runtime] = native
  }
  const kind = selected.requester_kind
  const requester: PeerTaskAdmission['requester'] = { kind: kind === 'user' || kind === 'system' ? kind : 'device',
    id: text(selected.peer_device_id), display_name: text(selected.peer_name), session: text(selected.peer_ref) }
  return { id: selected.id, title: text(selected.title), requester,
    created: timestamp(selected.created_at), updated: timestamp(selected.updated_at), threads, turns }
}

export function settledLegacyPeerHistory(archive: Awaited<ReturnType<typeof openLegacyPeerTasks>>, nodeId: string) {
  if (archive.evidence.nodeId !== nodeId || archive.evidence.requestConflicts || archive.evidence.needsReview) {
    throw new Error('只可补迁同一节点已结算且回执唯一的任务历史')
  }
  const sessions = [...archive.sessions()].map(session => planSession(session, new Map()))
  const turns = sessions.reduce((count, session) => count + session.turns.length, 0)
  if (sessions.length !== archive.evidence.sessions || turns !== archive.evidence.turns) {
    throw new Error('旧节点任务历史与验封计数不符')
  }
  return { sourceSha256: archive.sourceSha256, sessions, turns }
}

export interface LegacyPeerThreadBinding {
  session: string
  cwd: string
  transcript: HostedThreadBinding
  /** Original web archive owns the native thread when both old entries refer to the same record. */
  owner?: true
  /** The owning archive uses a combination and has yet to select a physical profile. */
  needsSupplier?: true
}

/** Resolve original Claude recordings against the active profile and the exact peer working directory. */
export async function planLegacyPeerThreadBindings(archive: Awaited<ReturnType<typeof openLegacyPeerTasks>>, nodeId: string,
  original: string, destination: string, cwd: string, signal: AbortSignal,
  knownOwner?: (session: string, target: SessionRef) => boolean) {
  const plan = settledLegacyPeerHistory(archive, nodeId)
  const source = await realpath(original)
  const home = await realpath(destination)
  if (source === home) throw new Error('原始节点记录与活动配置目录须独立')
  const expectedCwd = await realpath(cwd)
  const sessions = new Map<string, { id: string; thread: string }>()
  for (const session of plan.sessions) {
    const thread = session.threads['claude-code']
    if (!thread) continue
    const key = thread.toLowerCase()
    if (sessions.has(key)) throw new Error('多个旧节点任务引用同一个 Claude Code 线程')
    sessions.set(key, { id: session.id, thread })
  }
  const matchedCwd = new Set<string>()
  for await (const metadata of offlineClaudeArchives(join(source, 'projects'), target => sessions.has(target.id.toLowerCase()), signal)) {
    if (metadata.cwd && await realpath(metadata.cwd).catch(() => undefined) === expectedCwd) matchedCwd.add(metadata.id.toLowerCase())
  }
  const checks = await auditStoppedNativeThreads([...sessions.values()].map(({ id, thread }) => {
    const target = { ai: 'claude-code', id: thread } as const
    // The active transcript of an already linked web session may have gained new turns.
    return { row: { target, supplier: null }, source, home, verifySourceOnly: knownOwner?.(id, target) ? true : undefined }
  }), signal)
  const bindings: LegacyPeerThreadBinding[] = []
  let missing = 0, unverified = 0, workdirMismatch = 0
  for (const check of checks) {
    const key = check.target.id.toLowerCase()
    if (check.status === 'missing') missing++
    else if (!check.binding) unverified++
    else if (!matchedCwd.has(key)) workdirMismatch++
    else bindings.push({ session: sessions.get(key)!.id, cwd: expectedCwd, transcript: check.binding })
  }
  return { sourceSha256: plan.sourceSha256, references: sessions.size, missing, unverified, workdirMismatch, bindings }
}

const peerThreadRuntimes = [['codex', 'CODEX'], ['claude-code', 'CLAUDE'], ['dsh', 'DSH']] as const

async function inspectLegacyPeerNativeThreads(archivePath: string, settings: NodeJS.ProcessEnv, isolated?: string) {
  const archive = await openLegacyPeerTasks(archivePath)
  try {
    const totals = { threads: 0, installed: 0, restorable: 0, missing: 0, unverified: 0, unconfigured: 0 }
    const byRuntime: Partial<Record<Harness, typeof totals>> = {}
    let staged = 0
    const refs = new Map<Harness, string[]>()
    for (const session of archive.sessions()) {
      const { threads } = planSession(session, new Map())
      for (const [ai] of peerThreadRuntimes) {
        const id = threads[ai]
        if (!id) continue
        const current = refs.get(ai) ?? []
        current.push(id)
        refs.set(ai, current)
      }
    }
    const signal = AbortSignal.timeout(90_000)
    const home = async (path: string | undefined) => {
      if (!path || !isAbsolute(path)) return undefined
      const actual = await realpath(path).catch(error => { if (error.code !== 'ENOENT') throw error })
      return actual && (await lstat(actual)).isDirectory() ? actual : undefined
    }
    for (const [ai, label] of peerThreadRuntimes) {
      const ids = refs.get(ai) ?? []
      if (!ids.length) continue
      const source = await home(settings[`LINGNET_PEER_LEGACY_${label}_HOME`])
      const destination = isolated ? join(isolated, ai) : await home(settings[`LINGNET_${label}_HOME`])
      if (isolated && destination && source) await mkdir(destination, { mode: 0o700 })
      const tally = { threads: ids.length, installed: 0, restorable: 0, missing: 0, unverified: 0, unconfigured: 0 }
      if (!source || !destination || source === destination) tally.unconfigured = ids.length
      else {
        const checks = await auditStoppedNativeThreads(ids.map(id => ({
          row: { target: { ai, id }, supplier: null }, source, home: destination,
        })), signal)
        for (const { status } of checks) tally[status]++
        if (isolated) {
          const selected = checks.flatMap(({ status, target }) => status === 'restorable' ? [{
            row: { target, supplier: null }, source, home: destination,
          }] : [])
          staged += (await stageStoppedNativeThreads(selected, signal)).length
        }
      }
      byRuntime[ai] = tally
      for (const key of Object.keys(tally) as (keyof typeof tally)[]) totals[key] += tally[key]
    }
    return { ...totals, sessions: archive.evidence.sessions, byRuntime, ...(isolated ? { staged } : {}) }
  } finally { archive.close() }
}

/** Check the originals and the configured profiles without writing to either. */
export function auditLegacyPeerNativeThreads(archivePath: string, settings = process.env) {
  return inspectLegacyPeerNativeThreads(archivePath, settings)
}

/** Materialize only provable records under an unused local destination. */
export async function stageLegacyPeerNativeThreads(archive: string, destination: string, settings = process.env) {
  if (!isAbsolute(destination)) throw new Error('原生节点线程候选需要绝对目录')
  const absent = async () => {
    if (await lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error })) {
      throw new Error('原生节点线程候选目录已存在')
    }
  }
  await absent()
  await using temporary = await mkdtempDisposable(join(dirname(destination), '.peer-native-'))
  const staged = join(await realpath(temporary.path), 'profiles')
  await mkdir(staged, { mode: 0o700 })
  const result = await inspectLegacyPeerNativeThreads(archive, settings, staged)
  await absent()
  await rename(staged, destination)
  return result
}

async function takeNativeEvidence(sessions: Iterable<ArchiveSession>, bindings: string, runtime: keyof NativeBindings,
  inspect: (row: ArchiveTurn, prior: unknown, id: string, merges: ArchiveTurn[]) => Promise<LegacyNativeEvidence | undefined>) {
  const pending = await legacyNativeBindings(bindings)
  const matches = new Map<string, LegacyNativeEvidence>()
  for (const session of sessions) for (const turn of session.turns) {
    const thread = pending.get(turn.id)
    if (!thread) continue
    const merges = session.turns.filter(row => object(row.context).merged_into === turn.id)
    if (turn.runtime !== runtime || turn.status !== 'running' || turn.stage !== 'calling_ai' || turn.stage_label === '正在停止' ||
      turn.finished_at !== null || !withoutReport(turn.result_report) || turn.error_message !== null || !legacyPeerTaskSelection(turn).runnable ||
      Object.hasOwn(object(turn.context), 'merged_into') || !eligibleLiveMerges(turn, merges, session)) {
      throw new Error(`旧轮次不属于可核验的 ${runtime} 在途接管：${turn.id}`)
    }
    const match = await inspect(turn, object(session.runtime_threads)[runtime], thread, merges)
    if (!match) throw new Error(`${runtime} 原生记录未证明旧轮次投递：${turn.id}`)
    matches.set(turn.id, match)
    pending.delete(turn.id)
  }
  if (pending.size) throw new Error(`${runtime} 接管映射包含未选中的旧轮次`)
  return matches
}

async function readTakeoverEvidence(archivePath: string, destination: string, selected: () => Iterable<ArchiveSession>,
  bindings: NativeBindings, settings: NodeJS.ProcessEnv) {
  const codex = bindings.codex && await readLegacyCodexThreads(archivePath, destination, settings, read =>
    takeNativeEvidence(selected(), bindings.codex!, 'codex', async (row, prior, id) => matchLegacyCodexEvidence(row, prior, id, await read(id))))
  const claude = bindings['claude-code'] && await readLegacyClaudeThreads(archivePath, destination, settings, read =>
    takeNativeEvidence(selected(), bindings['claude-code']!, 'claude-code', async (row, prior, id, merges) =>
      matchLegacyClaudeEvidence(row, prior, id, await read(id), merges.map(merge => ({ id: merge.id, prompt: legacyPeerMergePrompt(merge) })))))
  return { codex, claude, evidence: new Map([...(codex || []), ...(claude || [])]) }
}

export async function stageLegacyPeerTakeover(archivePath: string, sessionId: string | undefined, destination: string, sourceStopped: boolean,
  bindings: NativeBindings = {}, settings = process.env) {
  if (!sourceStopped) throw new Error('需要确认旧节点已停止接待和执行')
  const archive = await openLegacyPeerTasks(archivePath)
  try {
    const { nodeId, requestConflicts } = archive.evidence
    if (requestConflicts) throw new Error('旧节点有冲突的固定请求编号，须先对账')
    const selected = () => sessionId === undefined ? archive.sessions() : [archive.session(sessionId)]
    const { codex, claude, evidence } = await readTakeoverEvidence(archivePath, destination, selected, bindings, settings)
    const runtimes = new Set<Harness>()
    let sessions = 0, turns = 0, history = 0, queued = 0, needsReview = 0, mergedPending = 0
    function* plan() {
      for (const detail of selected()) {
        const input = planSession(detail, evidence)
        sessions++
        turns += input.turns.length
        for (const turn of input.turns) {
          runtimes.add(turn.runtime)
          if (turn.state === 'pending') queued++
          else if (turn.state === 'merged') mergedPending++
          else if (turn.state === 'uncertain') needsReview++
          else history++
        }
        yield input
      }
    }
    return await writeCandidate(destination, async staged => {
      const repo = new Repository(staged)
      try { repo.stageLegacyPeerTakeover(nodeId, plan()) } finally { repo.close() }
      if (sessionId === undefined && (sessions !== archive.evidence.sessions || turns !== archive.evidence.turns)) {
        throw new Error('旧节点会话接管计数与封存快照不符')
      }
      const result = { nodeId, ...(sessionId === undefined ? { sessions, turns } : { sessionId }), history, queued, needsReview, runtimes: [...runtimes],
        ...(mergedPending ? { mergedPending } : {}),
        ...(codex ? { codexCheckpoints: codex.size } : {}), ...(claude ? { claudeCheckpoints: claude.size } : {}) }
      return { manifest: { format, sourceSha256: archive.sourceSha256, ...result }, result }
    }, manifestName, 'native')
  } finally { archive.close() }
}

/** Verify the staged workspace before its first start changes the database. */
async function withVerifiedPeerTakeover<T>(directory: string,
  inspect: (db: DatabaseSync, verified: TakeoverVerification) => T | Promise<T>): Promise<T> {
  const path = join(directory, manifestName)
  const info = await lstat(path)
  if (!info.isFile() || info.size > 4096) throw new Error('节点任务接管清单无效')
  const manifest = object(JSON.parse(await readFile(path, 'utf8')))
  const digest = /^[a-f0-9]{64}$/
  if (manifest.format !== format || !digest.test(text(manifest.sourceSha256)) || !digest.test(text(manifest.databaseSha256))) {
    throw new Error('节点任务接管清单无效')
  }
  const file = join(directory, databaseName('native'))
  if (await workspaceFileDigest(file) !== manifest.databaseSha256) throw new Error('节点任务接管候选 SHA-256 不匹配')
  // The digest rejects WAL sidecars. Open the sealed file without creating any.
  const uri = pathToFileURL(file)
  uri.searchParams.set('immutable', '1')
  const db = new DatabaseSync(uri.href, { readOnly: true })
  try {
    db.exec('BEGIN')
    const counts = db.prepare(`SELECT (SELECT node FROM peer_task_takeover) AS nodeId,
      (SELECT COUNT(*) FROM peer_task_sessions) AS sessions, (SELECT COUNT(*) FROM peer_task_turns) AS turns,
      (SELECT COUNT(*) FROM peer_task_turns WHERE finished IS NOT NULL) AS history,
      (SELECT COUNT(*) FROM queue WHERE state='pending') AS queued,
      (SELECT COUNT(*) FROM queue WHERE state='uncertain') AS needsReview,
      (SELECT COUNT(*) FROM peer_task_merges m JOIN peer_task_turns t ON t.id=m.turn
        JOIN queue q ON q.id=m.parent JOIN queue_steered_messages g ON g.turn=m.parent AND g.message=m.turn
        WHERE m.state='accepted' AND t.finished IS NULL AND q.state='pending') AS mergedPending`).get()!
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get() ||
      ['nodeId', 'history', 'queued', 'needsReview'].some(key => counts[key] !== manifest[key]) ||
      counts.mergedPending !== (manifest.mergedPending ?? 0) ||
      Number(counts.history) + Number(counts.queued) + Number(counts.needsReview) + Number(counts.mergedPending) !== counts.turns ||
      (manifest.sessionId === undefined ? counts.sessions !== manifest.sessions || counts.turns !== manifest.turns
        : counts.sessions !== 1 || db.prepare('SELECT id FROM peer_task_sessions').get()?.id !== manifest.sessionId)) {
      throw new Error('节点任务接管候选身份、计数或完整性不符')
    }
    const nativeCounts = db.prepare(`SELECT s.ai, COUNT(*) AS count FROM native_attempts a
      JOIN queue q ON q.id = a.id JOIN sessions s ON s.key = q.session GROUP BY s.ai`).all()
    const codexCheckpoints = Number(nativeCounts.find(row => row.ai === 'codex')?.count ?? 0)
    const claudeCheckpoints = Number(nativeCounts.find(row => row.ai === 'claude-code')?.count ?? 0)
    if ((manifest.codexCheckpoints ?? 0) !== codexCheckpoints || (manifest.claudeCheckpoints ?? 0) !== claudeCheckpoints ||
      nativeCounts.some(row => row.ai !== 'codex' && row.ai !== 'claude-code')) throw new Error('原生检查点计数不符')
    return await inspect(db, { nodeId: String(counts.nodeId), sessions: Number(counts.sessions), turns: Number(counts.turns),
      history: Number(counts.history), queued: Number(counts.queued), needsReview: Number(counts.needsReview),
      ...(manifest.mergedPending === undefined ? {} : { mergedPending: Number(counts.mergedPending) }),
      sourceSha256: text(manifest.sourceSha256), ...(manifest.sessionId === undefined ? {} : { sessionId: text(manifest.sessionId) }),
      ...(manifest.codexCheckpoints === undefined ? {} : { codexCheckpoints }),
      ...(manifest.claudeCheckpoints === undefined ? {} : { claudeCheckpoints }) })
  } finally { db.close() }
}

interface TakeoverVerification {
  nodeId: string; sessions: number; turns: number; history: number; queued: number; needsReview: number
  sourceSha256: string; sessionId?: string; mergedPending?: number; codexCheckpoints?: number; claudeCheckpoints?: number
}

export async function verifyLegacyPeerTakeover(directory: string) {
  return withVerifiedPeerTakeover(directory, (_db, verified) => verified)
}

export async function auditLegacyPeerTakeover(archivePath: string, directory: string, bindings: NativeBindings = {}, settings = process.env) {
  return withVerifiedPeerTakeover(directory, async (db, verified) => {
    const archive = await openLegacyPeerTasks(archivePath)
    try {
      if (archive.evidence.nodeId !== verified.nodeId || archive.sourceSha256 !== verified.sourceSha256 ||
        archive.evidence.requestConflicts) throw new Error('节点任务对账来源与候选不符')
      if ((verified.codexCheckpoints && !bindings.codex) || (verified.claudeCheckpoints && !bindings['claude-code'])) {
        throw new Error('节点任务对账需要接管时使用的原生轮次映射')
      }
      const sessionId = verified.sessionId
      const selected = () => sessionId === undefined ? archive.sessions() : [archive.session(sessionId)]
      const { codex, claude, evidence } = await readTakeoverEvidence(archivePath, directory, selected, bindings, settings)
      if ((codex ? codex.size : 0) !== (verified.codexCheckpoints ?? 0) || (claude ? claude.size : 0) !== (verified.claudeCheckpoints ?? 0)) {
        throw new Error('节点任务对账的原生轮次映射数量不符')
      }
      function* plans() {
        for (const session of selected()) yield planSession(session, evidence)
      }
      const audit = auditPeerTakeoverProjection(db, plans())
      return { ...verified, audit }
    } finally { archive.close() }
  })
}
