import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { harnesses, keyOf, type ChatMessage, type Folder, type LegacyContinuation, type Overview, type Session, type SessionRef } from '../src/domain.ts'
import type { AgentActivity } from '../src/agents.ts'
import { boundedLegacyBody, LegacyReader, legacyHistoryPageLimit, wideLegacyHistoryPageLimit,
  type LegacyCheckpointImage, type LegacyComment, type LegacyFavorite, type LegacyFolderAcl, type LegacyHistoryPageLimit,
  type LegacyOutbox, type LegacyQueuedItem, type LegacyReceipt } from './legacy-reader.ts'
import { Repository, ServiceError, type IncomingFile } from './repository.ts'
import { databaseName, workspaceFileDigest } from './storage-snapshot.ts'
import { legacyQueueControl, pendingLegacyRows, planLegacyContinuation } from './legacy-outbox.ts'
import { legacySessionSuppliers, type LegacySessionSupplier } from './legacy-combination.ts'
import { legacyDeliverySessionLimit, type LegacyDeliveryRow, type LegacyDeliverySource } from './legacy-delivery-source.ts'

const manifestName = 'legacy-history.json'
const format = 'lingnet-legacy-history-v1'
const batchFormat = 'lingnet-legacy-history-batch-v1'
const manifestLimit = 16 * 1024 * 1024
const sessionLimit = 128 * 1024 * 1024
export type MigratedAutoPlan = { ai?: SessionRef['ai']; model?: string; effort?: string; supplier?: string | null }

export interface LegacyHistoryImport {
  session: Session
  supplierSettings?: LegacySessionSupplier
  autoPlan?: MigratedAutoPlan
  folder?: Folder
  messages: { message: ChatMessage; files: IncomingFile[]; toolOutputs?: Map<string, Uint8Array> }[]
  agents?: AgentActivity[]
  comments?: LegacyComment[]
  favorites?: LegacyFavorite[]
  outbox?: { state: LegacyOutbox['state']; rows: (Omit<LegacyQueuedItem, 'files'> &
    { files: IncomingFile[]; controlSupplier?: string | null })[] }
  receipts?: LegacyReceipt[]
  checkpoint?: { checkpoint: LegacyContinuation['checkpoint']; plan: LegacyContinuation['plan'];
    files: IncomingFile[]; nativeDocumentText?: string; nativeImageInputs?: LegacyCheckpointImage[] }
}

export interface LegacyArchiveRepair {
  folder: string
  sha256: string
  items: (Pick<LegacyHistoryImport, 'session' | 'messages' | 'agents'> & {
    comments: LegacyComment[]
    favorites: LegacyFavorite[]
    receipts: LegacyReceipt[]
  })[]
}

export interface LegacyAgentRepair {
  session: SessionRef
  agents: AgentActivity[]
  messages: Pick<ChatMessage, 'id' | 'role' | 'text'>[]
  sealedToolHistory?: true
}

function fileReference(path: string, target: SessionRef, mode: 'files' | 'images') {
  const prefix = `/api/sessions/${target.ai}/${encodeURIComponent(target.id)}/${mode}/`
  const suffix = path.startsWith(prefix) ? path.slice(prefix.length) : ''
  const match = (mode === 'files' ? /^(\d+)\/(\d+)$/ : /^(\d+)$/).exec(suffix)
  if (!match) throw new ServiceError(409, '旧版附件引用无效')
  const position = Number(match[1])
  const slot = match[2] === undefined ? undefined : Number(match[2])
  if (!Number.isSafeInteger(position) || (slot !== undefined && !Number.isSafeInteger(slot))) throw new ServiceError(409, '旧版附件编号无效')
  return { position, slot }
}

function validateTarget(target: SessionRef) {
  if (!target || typeof target.id !== 'string') throw new Error('旧版会话地址无效')
  if (!harnesses.includes(target.ai) || !/^[\w-]{1,100}$/.test(target.id)) throw new Error('旧版会话地址无效')
}

async function capture(legacy: LegacyReader, target: SessionRef, catalog?: Overview, includeOutbox = false, delivery?: LegacyDeliveryRow,
  sourceStopped = false, fullToolOutputs = true) {
  const snapshot = await legacy.migrationHistory(target, catalog, includeOutbox, delivery, sourceStopped, fullToolOutputs)
  const verifyHistory = snapshot.verify
  let budget = sessionLimit
  const messages: LegacyHistoryImport['messages'] = []
  const checksums: { message: string; name: string; size: number; sha256: string }[] = []
  const verifyFiles: (() => Promise<void>)[] = []
  const readFile = async (file: { name: string; type?: string; stream: ReadableStream<Uint8Array>; size?: number }, maximum: number) => {
    const bytes = await boundedLegacyBody(file.stream, maximum)
    if (file.size !== undefined && bytes.length !== file.size) throw new ServiceError(409, '旧版文件大小与历史或队列记录不符')
    const name = file.name
    if (!name || name.length > 480 || /[\u0000-\u001f]/.test(name)) throw new ServiceError(409, '旧版附件名称无效')
    return { name, type: file.type || 'application/octet-stream', bytes }
  }
  for (const message of snapshot.messages) {
    budget -= Buffer.byteLength(JSON.stringify(message))
    const toolOutputs = new Map<string, Uint8Array>()
    for (const activity of message.activity ?? []) {
      const body = snapshot.fullToolOutputs.get(activity)
      if (body) {
        toolOutputs.set(activity.id, body)
        budget -= body.byteLength
      }
    }
    if (budget < 0) throw new ServiceError(413, '单会话迁移超出容量上限')
    const files: IncomingFile[] = []
    const save = async (load: () => Promise<Parameters<typeof readFile>[0]>) => {
      const file = await readFile(await load(), Math.min(budget, 24 * 1024 * 1024))
      const { bytes, name, type } = file
      const size = bytes.length
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      budget -= size
      files.push(file)
      checksums.push({ message: message.id, name, size, sha256 })
      verifyFiles.push(async () => {
        const observed = await readFile(await load(), size)
        if (observed.name !== name || observed.type !== type || createHash('sha256').update(observed.bytes).digest('hex') !== sha256) {
          throw new ServiceError(409, '旧版历史附件在迁移期间变化')
        }
      })
    }
    for (const ref of message.legacyFiles ?? []) {
      const { position, slot } = fileReference(ref.url, target, 'files')
      await save(async () => {
        const file = await legacy.historicalFile(target, position, slot!)
        if (file.name !== ref.name) { await file.stream.cancel(); throw new ServiceError(409, '旧版附件名称在读取期间改变') }
        return file
      })
    }
    for (const ref of message.images ?? []) {
      const { position } = fileReference(ref, target, 'images')
      await save(async () => {
        const image = await legacy.image(target, position)
        return { ...image, name: `image-${position}.${image.type.split('/')[1]}` }
      })
    }
    messages.push({ message, files, ...(toolOutputs.size ? { toolOutputs } : {}) })
  }
  const hash = createHash('sha256')
  // Preserve the text and media projection used by earlier sealed candidates.
  // Tool-output digests cover full bytes independently of the text and media projection.
  for (const { message: { activity: _activity, ...message } } of messages) hash.update(JSON.stringify(message) + '\n')
  const queuedFiles: { item: string; name: string; size: number; sha256: string }[] = []
  const inspectQueuedFile = async (reference: Parameters<LegacyReader['uploadedFile']>[0], item: string) => {
    const file = await readFile(await legacy.uploadedFile(reference), Math.min(budget, 24 * 1024 * 1024))
    const sum = createHash('sha256').update(file.bytes).digest('hex')
    const size = file.bytes.length
    const type = file.type
    budget -= size
    queuedFiles.push({ item, name: file.name, size, sha256: sum })
    verifyFiles.push(async () => {
      const copy = await readFile(await legacy.uploadedFile(reference), size)
      if (copy.type !== type || createHash('sha256').update(copy.bytes).digest('hex') !== sum) {
        throw new ServiceError(409, '旧版排队或续流附件在迁移期间变化')
      }
    })
    return file
  }
  const outbox = snapshot.outbox && { state: snapshot.outbox.state, rows: [] as NonNullable<LegacyHistoryImport['outbox']>['rows'] }
  if (snapshot.outbox && outbox) {
    budget -= Buffer.byteLength(JSON.stringify(snapshot.outbox))
    if (budget < 0) throw new ServiceError(413, '单会话迁移超出容量上限')
    for (const row of snapshot.outbox.rows) {
      const files: IncomingFile[] = []
      for (const reference of row.files) {
        files.push(await inspectQueuedFile(reference, row.metadata.id))
      }
      outbox.rows.push({ ...row, files })
    }
  }
  const turn = snapshot.outbox?.checkpoint
  const turnFiles: IncomingFile[] = []
  if (turn) for (const reference of turn.files) turnFiles.push(await inspectQueuedFile(reference, 'turn:' + turn.evidence.runId))
  const receiptBudget = budget
  const receipts = delivery?.receipts ?? (snapshot.hasReceiptExport ? await legacy.migrationReceipts(target, receiptBudget) : undefined)
  const receiptDigest = receipts && batchDigest(receipts)
  if (receipts) {
    const known = new Set(receipts.filter(row => row.source === 'outbox').map(row => row.id))
    if (outbox?.rows.some(row => !known.has(row.metadata.id))) throw new ServiceError(409, '旧版队列缺少对应的持续投递回执')
    budget -= Buffer.byteLength(JSON.stringify(receipts))
    if (budget < 0) throw new ServiceError(413, '单会话迁移超出容量上限')
  }
  const checkpoint = turn && { checkpoint: turn.evidence, files: turnFiles,
    plan: planLegacyContinuation(target, turn.evidence, receipts, turnFiles.length > 0),
    ...(turn.nativeDocumentText ? { nativeDocumentText: turn.nativeDocumentText } : {}),
    ...(turn.nativeImageInputs ? { nativeImageInputs: turn.nativeImageInputs } : {}) }
  budget -= Buffer.byteLength(JSON.stringify(snapshot.agents))
  if (budget < 0) throw new ServiceError(413, '单会话迁移超出容量上限')
  const input = { session: snapshot.session, folder: snapshot.folder, messages, agents: snapshot.agents, outbox, receipts, checkpoint } satisfies LegacyHistoryImport
  return { input, resource: snapshot.resource, settingsExported: snapshot.settingsExported, transcriptSha256: snapshot.transcriptSha256,
    rawHistorySha256: snapshot.rawHistorySha256, prefixToolSha256: snapshot.prefixToolSha256,
    bytes: sessionLimit - budget, verify: async (catalog?: Overview) => {
    await verifyHistory(catalog)
    for (const verify of verifyFiles) await verify()
    if (!delivery && receiptDigest && batchDigest(await legacy.migrationReceipts(target, receiptBudget)) !== receiptDigest) {
      throw new ServiceError(409, '旧版投递回执在迁移期间变化')
    }
  }, evidence: { records: snapshot.records, skippedKinds: snapshot.omittedKinds, attachments: checksums, historySha256: hash.digest('hex'),
    ...(snapshot.toolOutputsSha256 ? { toolOutputsSha256: snapshot.toolOutputsSha256 } : {}),
    ...(snapshot.unstarted ? { historyState: 'registered-without-transcript' as const } : {}),
    ...(outbox ? { outbox: { items: outbox.rows.length, attachments: queuedFiles, sha256: batchDigest(snapshot.outbox) } } : {}),
    ...(checkpoint ? { checkpoint: { action: checkpoint.plan.action, sha256: batchDigest(checkpoint.checkpoint) } } : {}),
    ...(receipts ? { receipts: { count: receipts.length, sha256: receiptDigest } } : {}) } }
}

export async function writeCandidate<Result>(destination: string, build: (path: string) => Promise<{ manifest: object; result: Result }>,
  filename: 'legacy-history.json' | 'legacy-acl.json' | 'legacy-write.json' | 'legacy-hosted-takeover.json' |
    'legacy-peer-history.json' | 'legacy-peer-tasks.json' | 'legacy-peer-takeover.json' = manifestName,
  mode: 'demo' | 'native' = 'demo') {
  const root = resolve(destination)
  await mkdir(root, { mode: 0o700 })
  const staged = join(root, 'candidate.tmp')
  const manifest = join(root, filename)
  try {
    const { manifest: evidence, result } = await build(staged)
    const payload = JSON.stringify({ ...evidence, capturedAt: Date.now(), databaseSha256: await workspaceFileDigest(staged) }, null, 2)
    if (Buffer.byteLength(payload) > manifestLimit) throw new ServiceError(413, '旧版候选清单超过容量上限')
    await writeFile(manifest, payload, { flag: 'wx', mode: 0o600 })
    await rename(staged, join(root, databaseName(mode)))
    return result
  } catch (error) {
    for (const path of [staged, staged + '-wal', staged + '-shm', staged + '-journal', manifest]) await unlink(path).catch(() => {})
    await rmdir(root).catch(() => {})
    throw error
  }
}

export async function stageLegacyHistory(origin: string, token: string, target: SessionRef, destination: string) {
  if (!token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  validateTarget(target)
  const legacy = new LegacyReader(origin, token, wideLegacyHistoryPageLimit)
  const { input, evidence, verify } = await capture(legacy, target)
  await verify()
  return writeCandidate(destination, async staged => {
    const repo = new Repository(staged)
    try { repo.stageLegacyHistory(input) } finally { repo.close() }
    const messages = input.messages.length
    return { manifest: { format, source: input.session, sourceFolder: input.folder, messages, ...evidence },
      result: { mode: 'recovery', session: { ai: input.session.ai, id: input.session.id }, messages,
        attachments: evidence.attachments.length, sourceRecords: evidence.records, skippedKinds: evidence.skippedKinds } }
  })
}

function orderedTargets(targets: readonly SessionRef[], catalog: Overview) {
  const groupRank = new Map(catalog.folders.map((folder, index) => [folder.id, index]))
  const nodes = new Map(catalog.sessions.map((session, index) => [keyOf(session), { index, group: groupRank.get(session.folder) }]))
  return [...targets].sort((left, right) => {
    const leftRank = nodes.get(keyOf(left)), rightRank = nodes.get(keyOf(right))
    return (leftRank?.group ?? Infinity) - (rightRank?.group ?? Infinity) ||
      (leftRank?.index ?? Infinity) - (rightRank?.index ?? Infinity)
  })
}

const batchDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function sessionSourceDigest(captured: Awaited<ReturnType<typeof capture>>) {
  const { input, resource, settingsExported, transcriptSha256, evidence } = captured
  return batchDigest({ session: input.session, resource, settingsExported, transcriptSha256, evidence,
    fileTypes: input.messages.flatMap(({ files }) => files.map(file => file.type)) })
}

export async function captureLegacyAgentRepair(origin: string, token: string, owner: string, requested: unknown) {
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > 16) {
    throw new ServiceError(400, '需要 1–16 个旧版会话编号')
  }
  const targets = requested.map(value => {
    if (!value || (value.ai !== 'codex' && value.ai !== 'claude-code') || typeof value.id !== 'string' ||
        !/^[\w-]{1,100}$/.test(value.id)) throw new ServiceError(400, '旧版会话编号或运行器无效')
    const sha256: unknown = value.rawHistorySha256
    if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))) {
      throw new ServiceError(400, '旧版转录摘要无效')
    }
    return { session: { ai: value.ai, id: value.id } as SessionRef, sha256 }
  })
  if (new Set(targets.map(({ session }) => keyOf(session))).size !== targets.length) throw new ServiceError(400, '旧版会话编号重复')
  const legacy = new LegacyReader(origin, token, wideLegacyHistoryPageLimit)
  const verifyOwner = async () => {
    const viewer = await legacy.migrationViewer()
    if (!viewer || typeof viewer !== 'object' || !('id' in viewer) || String(viewer.id) !== owner ||
        !('superuser' in viewer) || viewer.superuser !== true) throw new ServiceError(403, '补迁需要同一宿主管理员')
  }
  await verifyOwner()
  const catalog = await legacy.migrationOverview(targets.map(({ session }) => session))
  const repairs: LegacyAgentRepair[] = []
  let size = 0
  for (const { session, sha256 } of targets) {
    // This repair reads settled transcript events only; it does not import or unblock the outbox.
    const snapshot = await legacy.migrationHistory(session, catalog, false, undefined, false, false, { allowUnsettledOutbox: true })
    if (!snapshot.agents.length) continue
    await snapshot.verify(catalog)
    const messages = snapshot.messages.map(({ id, role, text }) => ({ id, role, text }))
    if (!messages.length && sha256 !== snapshot.rawHistorySha256) throw new ServiceError(409, '只有工具记录的会话缺少匹配的原转录摘要')
    const repair: LegacyAgentRepair = { session, agents: snapshot.agents, messages,
      ...(!messages.length ? { sealedToolHistory: true } : {}) }
    size += Buffer.byteLength(JSON.stringify(repair))
    if (size > sessionLimit) throw new ServiceError(413, '旧版子代理补迁超出容量上限')
    repairs.push(repair)
  }
  await verifyOwner()
  return repairs
}

export async function captureLegacyCodexArchives(origin: string, token: string, owner: string,
  requested: unknown): Promise<LegacyArchiveRepair> {
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > 16 ||
      requested.some(id => typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) || new Set(requested).size !== requested.length) {
    throw new ServiceError(400, '需要 1–16 个不同的旧版 Codex 归档编号')
  }
  const ids = (requested as string[]).toSorted()
  const targets = ids.map(id => ({ ai: 'codex' as const, id }))
  const legacy = new LegacyReader(origin, token, wideLegacyHistoryPageLimit)
  const checkOwner = async () => {
    const viewer = await legacy.migrationViewer()
    if (!viewer || typeof viewer !== 'object' || !('id' in viewer) || String(viewer.id) !== owner ||
        !('superuser' in viewer) || viewer.superuser !== true) {
      throw new ServiceError(403, '旧版归档来源需要同一宿主管理员')
    }
  }
  await checkOwner()
  const catalog = await legacy.migrationOverview(targets)
  const folder = catalog.folders.find(item => item.source === 'archive')?.id
  const selected = catalog.sessions.filter(row => row.ai === 'codex' && ids.includes(row.id))
  if (!folder || selected.length !== targets.length || selected.some(row => row.folder !== folder || !row.archived ||
      row.parent || row.status !== 'idle')) throw new ServiceError(409, '只可补入原归档中的独立空闲会话')
  const repairs = []
  let bytes = 0
  for (const target of targets) {
    // The history capture rejects active runs, pending work, and incomplete turns.
    const captured = await capture(legacy, target, catalog)
    const [feedback, saved, receipts] = await Promise.all([
      legacy.migrationComments(target), legacy.migrationFavorites(target), legacy.migrationReceipts(target, sessionLimit),
    ])
    bytes += captured.bytes + feedback.bytes + saved.bytes + Buffer.byteLength(JSON.stringify(receipts))
    if (bytes > sessionLimit) throw new ServiceError(413, '本批归档超出补迁容量上限')
    repairs.push({ captured, feedback, saved, receipts })
  }
  const confirmed = await legacy.migrationOverview(targets)
  for (const [index, { captured, feedback, saved, receipts }] of repairs.entries()) {
    const target = targets[index]!
    await captured.verify(confirmed)
    const [comments, favorites, confirmedReceipts] = await Promise.all([
      legacy.migrationComments(target), legacy.migrationFavorites(target), legacy.migrationReceipts(target, sessionLimit),
    ])
    if (comments.evidence.sha256 !== feedback.evidence.sha256 || favorites.evidence.sha256 !== saved.evidence.sha256 ||
        batchDigest(confirmedReceipts) !== batchDigest(receipts)) throw new ServiceError(409, '旧版归档附属记录在补迁期间变化')
  }
  await checkOwner()
  return { folder,
    sha256: batchDigest(repairs.map(({ captured, feedback, saved, receipts }) =>
      [sessionSourceDigest(captured), feedback.evidence.sha256, saved.evidence.sha256, batchDigest(receipts)])),
    items: repairs.map(({ captured: { input }, feedback, saved, receipts }) =>
      ({ session: input.session, messages: input.messages, agents: input.agents, comments: feedback.comments, favorites: saved.favorites, receipts })),
  }
}

async function checkMigrationIdle(legacy: LegacyReader) {
  const activity = await legacy.migrationActivity()
  if (activity.unassignedRuntimes.length) throw new ServiceError(409, '旧版仍有未分配会话的运行任务')
  if (activity.sessions.length) throw new ServiceError(409, '全量目录封存要求旧版运行器空闲')
}

function catalogReview(targets: readonly SessionRef[], catalog: Overview) {
  const scope = new Set(targets.map(keyOf))
  const sessions = catalog.sessions.filter(session => scope.has(keyOf(session)))
  const groups = new Set(sessions.map(session => session.folder))
  return { sessions, folders: catalog.folders.filter(folder => groups.has(folder.id)) }
}

function verifyCatalog(source: ReturnType<typeof catalogReview>, refreshed: ReturnType<typeof catalogReview>) {
  if (isDeepStrictEqual(refreshed, source)) return
  const sessions = new Map(refreshed.sessions.map(row => [keyOf(row), row]))
  const changes = source.sessions.flatMap(row => {
    const key = keyOf(row)
    const updated = sessions.get(key)
    if (!updated) return [`${key} 已离开选定目录`]
    if (isDeepStrictEqual(row, updated)) return []
    const fields = new Set([...Object.keys(row), ...Object.keys(updated)] as (keyof Session)[])
    return [`${key} ${[...fields].filter(field => !isDeepStrictEqual(row[field], updated[field]) ||
      Object.hasOwn(row, field) !== Object.hasOwn(updated, field)).join(', ')}`]
  })
  const groups = new Map(refreshed.folders.map(row => [row.id, row]))
  const original = new Set(source.sessions.map(keyOf))
  for (const row of refreshed.sessions) {
    if (!original.has(keyOf(row))) changes.push(`${keyOf(row)} 新进入目录`)
  }
  for (const group of source.folders) {
    if (!isDeepStrictEqual(group, groups.get(group.id))) changes.push(`分组 ${group.id} 已变化`)
  }
  const detail = changes.length ? [`${changes.length} 项变化`, ...changes.slice(0, 8)].join('\n') : '选定会话或分组顺序变化'
  throw new ServiceError(409, '旧版会话目录在迁移期间变化', { cause: new Error(detail) })
}

export async function stageLegacyFolders(origin: string, token: string, destination: string) {
  if (!token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  const legacy = new LegacyReader(origin, token)
  async function captureFolders() {
    const folders = await legacy.migrationWebFolders()
    if (!folders.length || folders.length > 1024 || new Set(folders.map(folder => folder.id)).size !== folders.length ||
      folders.some(folder => !folder.id?.trim() || !folder.name?.trim())) throw new Error('旧版分组目录无效')
    const capture: { source: Folder; acl: LegacyFolderAcl }[] = []
    for (const source of folders) capture.push({ source, acl: await legacy.migrationFolderAcl(source.id) })
    return capture
  }
  const folders = await captureFolders()
  return writeCandidate(destination, async staged => {
    const repo = new Repository(staged)
    try {
      const writer = repo.beginLegacyBatch()
      for (const { source } of folders) writer.addFolder(source)
      if (batchDigest(await captureFolders()) !== batchDigest(folders)) throw new Error('旧版分组目录或权限在迁移期间变化')
      const manifest = { format: batchFormat, directoryOnly: true, sourceOrigin: new URL(origin).origin, folderSources: 1,
        sessions: [], folders, messages: 0, attachments: 0, records: 0 }
      writer.seal(batchDigest(manifest))
      return { manifest, result: { mode: 'recovery', directoryOnly: true, folders: folders.length, sessions: 0 } }
    } finally { repo.close() }
  })
}

function batchTargetKeys(targets: readonly SessionRef[]) {
  if (!Array.isArray(targets) || !targets.length || targets.length > legacyDeliverySessionLimit) {
    throw new Error(`批量候选须包含 1–${legacyDeliverySessionLimit} 个会话`)
  }
  targets.forEach(validateTarget)
  const selected = new Set(targets.map(keyOf))
  if (selected.size !== targets.length) throw new Error('批量候选不能重复选择会话')
  return selected
}

export async function stageLegacyBatch(origin: string, token: string, selection: readonly SessionRef[] | undefined, destination: string,
  { includeOutbox = false, suppliers, includeAllFolders = false, deliverySource, completeDirectory = false, stoppedSource = false }: {
    includeOutbox?: boolean; suppliers?: { mapping: string; combinations: string; sourceOrigin?: string }; includeAllFolders?: boolean
    deliverySource?: LegacyDeliverySource; completeDirectory?: boolean; stoppedSource?: boolean
  } = {}) {
  if (!token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  if (selection === undefined && !completeDirectory) throw new Error('自动选择会话仅适用于全量目录封存')
  const explicit = selection === undefined ? undefined : batchTargetKeys(selection)
  if (deliverySource && !includeOutbox) throw new Error('只读投递快照需要包含发件箱')
  if (completeDirectory && (!deliverySource || !includeAllFolders)) throw new Error('全量目录封存需要所有网页分组和只读投递快照')
  if (stoppedSource && !completeDirectory) throw new Error('停写镜像方式要求全量目录封存')
  if (suppliers?.sourceOrigin && !stoppedSource) throw new Error('单独的供应来源要求使用停写镜像')
  const legacy = new LegacyReader(origin, token, wideLegacyHistoryPageLimit)
  const readCatalog = () => completeDirectory ? legacy.migrationDirectory(true) : legacy.migrationOverview(selection!)
  if (completeDirectory) await checkMigrationIdle(legacy)
  const catalog = await readCatalog()
  const targets = selection ?? catalog.sessions.map(({ ai, id }) => ({ ai, id }))
  const selected = explicit ?? batchTargetKeys(targets)
  const reviewCatalog = (catalog: Overview) => completeDirectory ? { sessions: catalog.sessions, folders: catalog.folders }
    : catalogReview(targets, catalog)
  if (completeDirectory) {
    if (explicit) {
      const observed = new Set(catalog.sessions.map(keyOf))
      const missing = catalog.sessions.filter(row => !selected.has(keyOf(row))).length
      const unknown = targets.filter(row => !observed.has(keyOf(row))).length
      if (missing || unknown) throw new ServiceError(409, `全量目录选择不匹配：遗漏 ${missing} 条，目录外 ${unknown} 条`)
    }
    if (catalog.sessions.some(row => row.status === 'busy')) throw new ServiceError(409, '全量目录封存要求旧版运行器空闲')
  }
  if (catalog.sessions.some(session => selected.has(keyOf(session)) && session.parent && !selected.has(keyOf(session.parent)))) {
    throw new ServiceError(409, '批量候选缺少父项，请一并选择')
  }
  const ordered = orderedTargets(targets, catalog)
  const sourceNode = deliverySource && await legacy.migrationNodeId()
  const delivery = deliverySource && await deliverySource(ordered, sourceNode!)
  const stoppedCopyId = stoppedSource ? delivery?.copyId : undefined
  const archiveAcl = stoppedSource ? await legacy.requireMigrationMirror(sourceNode!, stoppedCopyId) : null
  const supplierReader = suppliers?.sourceOrigin ? new LegacyReader(suppliers.sourceOrigin, token) : legacy
  const verifySupplierNode = async () => {
    if (supplierReader !== legacy && await supplierReader.migrationNodeId() !== sourceNode) {
      throw new Error('供应来源节点与停写镜像不符')
    }
  }
  await verifySupplierNode()
  const binding = suppliers && await legacySessionSuppliers(supplierReader, suppliers.mapping, suppliers.combinations)
  if (delivery) for (const target of ordered) {
    const row = delivery.sessions.get(keyOf(target))
    if (!row) throw new ServiceError(409, '旧版投递快照缺少选定会话')
    // Check the entire source queue scope before downloading any history.
    pendingLegacyRows(row.view, target, stoppedSource)
  }
  const sourceDirectory = reviewCatalog(catalog)
  const categories = await legacy.migrationFeedbackCategories()
  const categoriesDigest = batchDigest(categories)
  const webFolders = includeAllFolders ? await legacy.migrationWebFolders() : undefined
  if (webFolders && webFolders.length > 1024) throw new Error('旧版分组目录超出批量上限')
  return writeCandidate(destination, async staged => {
    const repo = new Repository(staged)
    try {
      const writer = repo.beginLegacyBatch()
      writer.installCategories(categories)
      const groups = new Map<string, { source: Folder; acl: LegacyFolderAcl | null }>()
      for (const source of webFolders ?? []) {
        writer.addFolder(source)
        groups.set(source.id, { source, acl: await legacy.migrationFolderAcl(source.id) })
      }
      const reviews = []
      const checks: ((refreshed: Overview) => Promise<void>)[] = []
      let bytes = 0, messages = 0, attachments = 0, records = 0, commentCount = 0, favoriteCount = 0
      let outboxItems = 0, supplierSessions = 0, autoPlanSessions = 0
      for (const target of ordered) {
        const durable = delivery?.sessions.get(keyOf(target))
        const captured = await capture(legacy, target, catalog, includeOutbox, durable, stoppedSource)
        const { input, resource, settingsExported, verify, bytes: size, evidence } = captured
        const sourceSha256 = completeDirectory ? sessionSourceDigest(captured) : undefined
        if (binding && !settingsExported) throw new ServiceError(409, '旧会话无法核实固定供应设置')
        const supplierSettings = await binding?.capture(target, input.session.model, resource)
        const controlSuppliers: Record<string, string | null> = Object.create(null)
        for (const row of input.outbox?.rows ?? []) {
          const control = row.metadata.control
          if (!binding || row.metadata.kind !== 'model' || typeof control?.resource !== 'string') continue
          const model = typeof control.model === 'string' && control.model ? control.model : undefined
          const supplier = control.resource
            ? (await binding.capture(target, model, control.resource))?.supplier : binding.controlDefault(target.ai)
          if (supplier !== undefined && legacyQueueControl(row.metadata, supplier)) {
            row.controlSupplier = supplier
            controlSuppliers[row.metadata.id] = supplier
          }
        }
        const planner = input.outbox?.state.autoplanSettings
        // The old planner runs Codex for Codex queues and Claude Code for the other queues.
        const plannerHarness = target.ai === 'dsh' ? 'claude-code' : target.ai
        const fixedPlanner = planner?.resource
          ? await binding?.capture({ ...target, ai: plannerHarness },
            planner.model ?? (plannerHarness === target.ai ? input.session.model : undefined), planner.resource) : undefined
        if (planner?.resource && !fixedPlanner) throw new ServiceError(409, '旧版自动排程供应缺少映射', { cause: new Error(keyOf(target)) })
        const autoPlan: MigratedAutoPlan | undefined = planner && {
          ...(plannerHarness !== target.ai ? { ai: plannerHarness } : {}),
          model: planner.model, effort: planner.effort, supplier: fixedPlanner?.supplier ?? null,
        }
        const folder = input.folder
        if (!folder) throw new ServiceError(409, '旧版会话的分组无法核实')
        if (!groups.has(folder.id)) {
          const acl = folder.source === 'archive' ? archiveAcl
            : folder.source || folder.id === 'unassigned' ? null : await legacy.migrationFolderAcl(folder.id)
          groups.set(folder.id, { source: folder, acl })
        }
        const [{ comments, bytes: feedbackBytes, evidence: feedback }, favoriteExport] = await Promise.all([
          legacy.migrationComments(target), legacy.migrationFavorites(target),
        ])
        const sessionBytes = size + feedbackBytes + favoriteExport.bytes
        if (sessionBytes > sessionLimit) throw new ServiceError(413, '单会话迁移超出容量上限')
        bytes += sessionBytes
        if (bytes > 8 * 1024 ** 3) throw new ServiceError(413, '批量候选超出 8 GiB 数据上限')
        const { favorites, evidence: favoriteEvidence } = favoriteExport
        writer.add({ ...input, comments, favorites, supplierSettings, autoPlan })
        if (supplierSettings) supplierSessions++
        if (autoPlan) autoPlanSessions++
        records += evidence.records
        messages += input.messages.length
        attachments += evidence.attachments.length
        commentCount += comments.length
        favoriteCount += favorites.length
        outboxItems += input.outbox?.rows.length ?? 0
        const sessionModel = input.session.model
        checks.push(async refreshed => {
          await verify(refreshed)
          if (binding && JSON.stringify(await binding.capture(target, sessionModel, resource)) !== JSON.stringify(supplierSettings)) {
            throw new ServiceError(409, '旧版会话实际供应或待切换供应在迁移期间变化')
          }
          const [updatedComments, updatedFavorites] = await Promise.all([legacy.migrationComments(target), legacy.migrationFavorites(target)])
          if (updatedComments.evidence.sha256 !== feedback.sha256) {
            throw new ServiceError(409, '旧版评论在迁移期间变化')
          }
          if (updatedFavorites.evidence.sha256 !== favoriteEvidence.sha256) throw new ServiceError(409, '旧版收藏在迁移期间变化')
        })
        reviews.push({ source: input.session, messages: input.messages.length, ...evidence, feedback, favorites: favoriteEvidence,
          rawHistorySha256: captured.rawHistorySha256,
          ...(captured.prefixToolSha256 ? { prefixToolSha256: captured.prefixToolSha256 } : {}),
          ...(sourceSha256 ? { sourceSha256 } : {}),
          ...(durable?.manualName !== undefined ? { manualName: durable.manualName } : {}),
          ...(Object.keys(controlSuppliers).length ? { controlSuppliers } : {}),
          ...(supplierSettings ? { supplierSettings } : {}), ...(autoPlan ? { autoPlan } : {}) })
      }
      const reviewAcls = async () => {
        for (const [id, value] of groups) if (!value.source.source && value.acl &&
            batchDigest(await legacy.migrationFolderAcl(id)) !== batchDigest(value.acl)) {
          throw new ServiceError(409, '旧版分组权限在迁移期间变化')
        }
      }
      const refreshed = await readCatalog()
      verifyCatalog(sourceDirectory, reviewCatalog(refreshed))
      const registrations = reviews.filter(row => row.historyState === 'registered-without-transcript').map(row => row.source)
      const reviewFinalCatalog = async () => {
        const final = await readCatalog()
        verifyCatalog(sourceDirectory, reviewCatalog(final))
        await legacy.verifyUnstartedRegistrations(registrations, final)
      }
      await reviewAcls()
      for (const verify of checks) await verify(refreshed)
      await reviewAcls()
      if (!completeDirectory) await reviewFinalCatalog()
      if (webFolders && batchDigest(await legacy.migrationWebFolders()) !== batchDigest(webFolders)) {
        throw new ServiceError(409, '旧版分组目录在迁移期间变化')
      }
      if (batchDigest(await legacy.migrationFeedbackCategories()) !== categoriesDigest) throw new ServiceError(409, '旧版反馈类别在迁移期间变化')
      await binding?.verify()
      await verifySupplierNode()
      if (delivery) {
        const node = await legacy.migrationNodeId()
        const finalDelivery = await deliverySource!(ordered, node)
        if (node !== sourceNode || finalDelivery.sha256 !== delivery.sha256 || (stoppedSource && finalDelivery.copyId !== stoppedCopyId)) {
          throw new ServiceError(409, '旧版只读投递快照在迁移期间变化')
        }
      }
      if (completeDirectory) {
        await reviewFinalCatalog()
        await checkMigrationIdle(legacy)
      }
      if (stoppedSource && batchDigest(await legacy.requireMigrationMirror(sourceNode!, stoppedCopyId)) !== batchDigest(archiveAcl)) {
        throw new ServiceError(409, '旧版历史访问范围在迁移期间变化')
      }
      const manifest = { format: batchFormat, sourceOrigin: new URL(origin).origin, folderSources: 1, sessions: reviews, folders: [...groups.values()], messages, attachments, records,
        comments: commentCount, favorites: favoriteCount, feedbackCategories: { count: categories.length, sha256: categoriesDigest },
        ...(webFolders ? { fullWebFolders: webFolders.map(folder => folder.id) } : {}),
        ...(completeDirectory ? { completeDirectory: true, historyPageLimit: wideLegacyHistoryPageLimit, folderSidebarSettings: 4,
          sourceDirectorySha256: batchDigest(sourceDirectory),
          sourceWebFoldersSha256: batchDigest(webFolders) } : {}),
        ...(delivery ? { deliverySourceSha256: delivery.sha256, sourceNode } : {}),
        ...(stoppedCopyId ? { stoppedCopyId } : {}),
        ...(includeOutbox ? { outboxItems } : {}), ...(autoPlanSessions ? { autoPlanSessions } : {}),
        ...(binding ? { supplierSessions, supplierSourceDigest: binding.sourceDigest, supplierMappingDigest: binding.mappingDigest } : {}) }
      writer.seal(batchDigest(manifest))
      const registeredWithoutTranscript = registrations.length
      return { manifest, result: { mode: 'recovery', sessions: ordered.length, messages, attachments, sourceRecords: records,
        comments: commentCount, favorites: favoriteCount, ...(includeOutbox ? { outboxItems } : {}),
        ...(stoppedSource ? { archivedSessions: reviews.filter(({ source }) => source.archived).length } : {}),
        ...(completeDirectory ? { completeDirectory: true } : {}),
        ...(autoPlanSessions ? { autoPlanSessions } : {}),
        ...(registeredWithoutTranscript ? { registeredWithoutTranscript } : {}),
        ...(binding ? { supplierSessions } : {}) } }
    } finally { repo.close() }
  })
}

async function readLegacyManifest(destination: string) {
  const root = resolve(destination)
  const manifest = join(root, manifestName)
  const details = await lstat(manifest)
  if (!details.isFile() || details.size > manifestLimit) throw new Error('旧版候选清单无效')
  const data = JSON.parse(await readFile(manifest, 'utf8'))
  if (![format, batchFormat].includes(data?.format) || typeof data.databaseSha256 !== 'string' || !/^[a-f\d]{64}$/.test(data.databaseSha256) ||
    !Number.isSafeInteger(data.messages) || data.messages < 0) throw new Error('旧版候选清单无效')
  return data
}

async function verifyBatch(data: any, file: string) {
  const { databaseSha256, capturedAt, ...evidence } = data
  if (evidence.historyPageLimit !== undefined && evidence.historyPageLimit !== wideLegacyHistoryPageLimit) {
    throw new Error('旧版候选历史页宽无效')
  }
  if (evidence.folderSidebarSettings !== undefined && ![1, 2, 3, 4].includes(evidence.folderSidebarSettings)) {
    throw new Error('旧版候选分组设置版本无效')
  }
  const historyPageLimit: LegacyHistoryPageLimit = evidence.historyPageLimit === undefined ? legacyHistoryPageLimit : wideLegacyHistoryPageLimit
  if (evidence.format !== batchFormat || !Array.isArray(evidence.sessions) || !Array.isArray(evidence.folders) ||
    (evidence.directoryOnly === true
      ? !evidence.folders.length || evidence.sessions.length !== 0 || evidence.messages !== 0 || evidence.attachments !== 0
      : !evidence.sessions.length) ||
    !Number.isSafeInteger(evidence.attachments) || evidence.attachments < 0 ||
    [evidence.comments, evidence.favorites, evidence.outboxItems, evidence.supplierSessions, evidence.autoPlanSessions]
      .some(count => count !== undefined && (!Number.isSafeInteger(count) || count < 0)) ||
    (evidence.deliverySourceSha256 !== undefined && (typeof evidence.deliverySourceSha256 !== 'string' ||
      !/^[a-f\d]{64}$/.test(evidence.deliverySourceSha256) || evidence.outboxItems === undefined)) ||
    (evidence.sourceNode !== undefined && (typeof evidence.sourceNode !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(evidence.sourceNode) || evidence.deliverySourceSha256 === undefined)) ||
    (evidence.completeDirectory !== undefined && (evidence.completeDirectory !== true || evidence.directoryOnly === true ||
      !Array.isArray(evidence.fullWebFolders) || evidence.sourceNode === undefined)) ||
    (evidence.stoppedCopyId !== undefined && (evidence.completeDirectory !== true ||
      typeof evidence.stoppedCopyId !== 'string' || !/^[a-f0-9]{32}$/.test(evidence.stoppedCopyId))) ||
    (evidence.supplierMappingDigest !== undefined && (typeof evidence.supplierMappingDigest !== 'string' ||
      !/^[a-f\d]{64}$/.test(evidence.supplierMappingDigest) || evidence.supplierSessions === undefined)) ||
    (evidence.supplierSessions !== undefined && (typeof evidence.supplierSourceDigest !== 'string' ||
      !/^[a-f\d]{64}$/.test(evidence.supplierSourceDigest)))) {
    throw new Error('旧版批量候选清单无效')
  }
  if (await workspaceFileDigest(file) !== databaseSha256) throw new Error('旧版候选 SHA-256 不匹配')
  const registrations = evidence.sessions.filter((row: { historyState?: unknown }) => row.historyState !== undefined)
  if (registrations.some((row: { historyState: unknown; records: unknown; messages: unknown; receipts?: { count: number } }) =>
    row.historyState !== 'registered-without-transcript' || row.records !== 0 || row.messages !== 0 || row.receipts?.count !== 0)) {
    throw new Error('旧版未启动会话登记证据无效')
  }
  const evidenceSha256 = batchDigest(evidence)
  const sessions = evidence.sessions as { source: Session; messages: number; supplierSettings?: LegacySessionSupplier;
    autoPlan?: MigratedAutoPlan; controlSuppliers?: Record<string, string | null> }[]
  const repo = new Repository(file, false, true)
  try {
    if (repo.legacyBatchEvidence() !== evidenceSha256) throw new Error('旧版批量对账摘要与数据库不一致')
    if (sessions.some(row => batchDigest(repo.legacyControlSuppliers(row.source)) !== batchDigest(row.controlSuppliers ?? {}))) {
      throw new Error('旧版队列控制项供应与数据库不一致')
    }
    if (sessions.some(({ source }) => repo.legacyPermissionMode(source) !== source.legacyPermissionMode)) {
      throw new Error('旧版会话运行权限与数据库不一致')
    }
    if (evidence.folderSources === 1 && (evidence.folders as { source: Folder }[]).some(
      ({ source }) => repo.folderSource(source.id) !== source.source)) throw new Error('旧版分组来源与数据库不一致')
    if (evidence.supplierSessions !== undefined) {
      if (sessions.filter(row => row.supplierSettings).length !== evidence.supplierSessions ||
        sessions.some(row => JSON.stringify(repo.legacySupplierSettings(row.source)) !== JSON.stringify(row.supplierSettings))) {
        throw new Error('旧版会话供应与数据库不一致')
      }
    }
    if (evidence.autoPlanSessions !== undefined) {
      if (sessions.filter(row => row.autoPlan).length !== evidence.autoPlanSessions ||
        sessions.some(row => JSON.stringify(repo.legacyAutoQueuePlan(row.source)) !== JSON.stringify(row.autoPlan))) {
        throw new Error('旧版自动排程与数据库不一致')
      }
    }
  } finally { repo.close() }
  // Pick one populated history per runtime and visibility group when available.
  const entrySamples = new Map<string, typeof sessions[number]>()
  for (const row of sessions) {
    const group = row.source.ai + ':' + (row.source.archived === true)
    const previous = entrySamples.get(group)
    if (!previous || row.messages > previous.messages) entrySamples.set(group, row)
  }
  const stoppedSourceSeal = evidence.completeDirectory === true && validDigest(evidence.sourceDirectorySha256) &&
    validDigest(evidence.sourceWebFoldersSha256) && validDigest(evidence.feedbackCategories?.sha256) &&
    evidence.sessions.every((row: { sourceSha256?: unknown; feedback?: { sha256?: unknown }; favorites?: { sha256?: unknown } }) =>
      validDigest(row.sourceSha256) && validDigest(row.feedback?.sha256) && validDigest(row.favorites?.sha256)) ? {
      directorySha256: evidence.sourceDirectorySha256, webFoldersSha256: evidence.sourceWebFoldersSha256,
      categoriesSha256: evidence.feedbackCategories.sha256 as string,
      folderSidebarSettings: evidence.folderSidebarSettings as 1 | 2 | 3 | 4 | undefined,
      historyPageLimit,
      sessions: evidence.sessions as { source: SessionRef; sourceSha256: string; toolOutputsSha256?: string; prefixToolSha256?: string;
        feedback: { sha256: string }; favorites: { sha256: string } }[],
    } : undefined
  return { databaseSha256: databaseSha256 as string, evidenceSha256,
    sourceOrigin: evidence.sourceOrigin as string | undefined, sourceNode: evidence.sourceNode as string | undefined,
    deliverySourceSha256: evidence.deliverySourceSha256 as string | undefined,
    stoppedCopyId: evidence.stoppedCopyId as string | undefined,
    directoryOnly: evidence.directoryOnly === true,
    completeDirectory: evidence.completeDirectory === true,
    stoppedSourceSeal,
    entrySamples: [...entrySamples.values()].map(({ source }) => keyOf(source)),
    targets: evidence.sessions.map((row: { source: SessionRef }) => ({ ai: row.source.ai, id: row.source.id })) as SessionRef[],
    folders: evidence.folders as { source: Folder; acl: LegacyFolderAcl | null }[],
    sessions: evidence.sessions.length, messages: evidence.messages as number, attachments: evidence.attachments as number,
    registeredWithoutTranscript: registrations.length,
    comments: evidence.comments as number | undefined, favorites: evidence.favorites as number | undefined,
    outboxItems: evidence.outboxItems as number | undefined, supplierSessions: evidence.supplierSessions as number | undefined,
    autoPlanSessions: evidence.autoPlanSessions as number | undefined }
}

export async function verifiedLegacyBatch(source: string, copy: string) {
  return verifyBatch(await readLegacyManifest(source), copy)
}

export function foldersForLegacySeal(folders: Folder[], version?: 1 | 2 | 3 | 4): Folder[] {
  if (version === 4) return folders
  return folders.map(({ permissionDefaults: _permission, ...folder }) => {
    if (version === 3) return folder
    const { supplierDefaults: _suppliers, ...earlier } = folder
    if (version === 2) return earlier
    const { runtimeDefaults: _defaults, preferredHarness, displayLimit, ...basic } = earlier
    return version === 1 ? { ...basic, preferredHarness, displayLimit } : basic
  })
}

export async function verifyStoppedLegacySource(origin: string, token: string, batch: Awaited<ReturnType<typeof verifiedLegacyBatch>>,
  delivery: Awaited<ReturnType<LegacyDeliverySource>>) {
  if (!token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  const seal = batch.stoppedSourceSeal
  if (!seal) throw new Error('旧候选缺少停写目录和转录的对账摘要，请重做迁移候选')
  const legacy = new LegacyReader(origin, token, seal.historyPageLimit)
  if (!batch.sourceNode) throw new Error('全量候选缺少旧节点身份')
  const node = batch.sourceNode
  if (batch.stoppedCopyId && delivery.copyId !== batch.stoppedCopyId) {
    throw new Error('完整候选和当前停写镜像来自不同副本')
  }
  const archive = batch.folders.find(({ source }) => source.source === 'archive')
  const checkCopy = async () => {
    const audience = await legacy.requireMigrationMirror(node, delivery.copyId)
    if (archive && (batch.stoppedCopyId || archive.acl) && batchDigest(audience) !== batchDigest(archive.acl)) {
      throw new Error('停写后的旧版历史访问范围与封存不一致，请重做迁移候选')
    }
  }
  await checkCopy()
  if (await legacy.migrationNodeId() !== batch.sourceNode) throw new Error('停写镜像旧节点身份与封存不一致')
  const sealedFolders = (folders: Folder[]) => foldersForLegacySeal(folders, seal.folderSidebarSettings)
  const checkDirectory = async () => {
    await checkMigrationIdle(legacy)
    const catalog = await legacy.migrationDirectory(true)
    const { sessions, folders } = catalog
    if (batchDigest({ sessions, folders: sealedFolders(folders) }) !== seal.directorySha256 ||
      batchDigest(sealedFolders(await legacy.migrationWebFolders())) !== seal.webFoldersSha256) {
      throw new Error('停写后的旧版会话或分组目录与封存不一致，请重做迁移候选')
    }
    return catalog
  }
  const catalog = await checkDirectory()
  if (batchDigest(await legacy.migrationFeedbackCategories()) !== seal.categoriesSha256) {
    throw new Error('停写后的旧版反馈类别与封存不一致，请重做迁移候选')
  }
  for (const { source, acl } of batch.folders) {
    if (!source.source && acl && batchDigest(await legacy.migrationFolderAcl(source.id)) !== batchDigest(acl)) {
      throw new Error(`停写后的旧版分组权限与封存不一致：${source.id}`)
    }
  }
  const registrations: SessionRef[] = []
  for (const row of seal.sessions) {
    const target = { ai: row.source.ai, id: row.source.id }
    const key = keyOf(target)
    const durable = delivery.sessions.get(key)
    if (!durable) throw new Error(`停写后的旧版投递快照缺少会话：${key}`)
    const captured = await capture(legacy, target, catalog, true, durable, !!batch.stoppedCopyId,
      !!(row.toolOutputsSha256 || row.prefixToolSha256))
    if (sessionSourceDigest(captured) !== row.sourceSha256 ||
        (row.prefixToolSha256 !== undefined && captured.prefixToolSha256 !== row.prefixToolSha256)) {
      throw new Error(`停写后的旧版会话转录、设置或附件与封存不一致：${key}`)
    }
    if (captured.evidence.historyState === 'registered-without-transcript') registrations.push(target)
    const [feedback, favorites] = await Promise.all([legacy.migrationComments(target), legacy.migrationFavorites(target)])
    if (feedback.evidence.sha256 !== row.feedback.sha256 || favorites.evidence.sha256 !== row.favorites.sha256) {
      throw new Error(`停写后的旧版会话评论或收藏与封存不一致：${key}`)
    }
  }
  const final = await checkDirectory()
  await legacy.verifyUnstartedRegistrations(registrations, final)
  await checkCopy()
  return checkCopy
}

/** Read the original evidence behind an already verified ACL copy, without opening the batch database. */
export async function legacyBatchRollbackEvidence(source: string, seal: { sourceSha256: string; evidenceSha256: string }) {
  const { databaseSha256, capturedAt, ...evidence } = await readLegacyManifest(source)
  if (evidence.format !== batchFormat || databaseSha256 !== seal.sourceSha256 || batchDigest(evidence) !== seal.evidenceSha256 ||
      !Array.isArray(evidence.sessions) || !/^[a-f0-9]{64}$/.test(evidence.deliverySourceSha256 ?? '') ||
      typeof evidence.sourceNode !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(evidence.sourceNode)) {
    throw new Error('回切需要与 ACL 基线匹配且含旧节点身份的批量清单')
  }
  return { node: evidence.sourceNode as string, supplierMappingDigest: evidence.supplierMappingDigest as string | undefined,
    completeDirectory: evidence.completeDirectory === true,
    feedbackCategoryCount: typeof evidence.feedbackCategories?.count === 'number' &&
      /^[a-f0-9]{64}$/.test(evidence.feedbackCategories.sha256) ? evidence.feedbackCategories.count as number : undefined,
    folders: evidence.folders as { source: Folder; acl: LegacyFolderAcl | null }[],
    fullWebFolders: evidence.fullWebFolders as string[] | undefined,
    sessions: evidence.sessions as {
    source: SessionRef; records: number; messages: number; historyState?: string; manualName?: string | null; rawHistorySha256?: string;
    prefixToolSha256?: string
  }[] }
}

export async function verifyLegacyHistory(destination: string) {
  const data = await readLegacyManifest(destination)
  const file = join(resolve(destination), databaseName('demo'))
  if (data.format === batchFormat) {
    const { sessions, messages, attachments, comments, favorites, outboxItems, supplierSessions, autoPlanSessions,
      registeredWithoutTranscript, directoryOnly, completeDirectory, folders } = await verifyBatch(data, file)
    return { verified: true, sessions, messages, attachments, ...(directoryOnly ? { directoryOnly, folders: folders.length } : {}),
      ...(completeDirectory ? { completeDirectory } : {}),
      ...(comments === undefined ? {} : { comments }),
      ...(favorites === undefined ? {} : { favorites }), ...(outboxItems === undefined ? {} : { outboxItems }),
      ...(registeredWithoutTranscript ? { registeredWithoutTranscript } : {}),
      ...(autoPlanSessions === undefined ? {} : { autoPlanSessions }),
      ...(supplierSessions === undefined ? {} : { supplierSessions }) }
  }
  if (await workspaceFileDigest(file) !== data.databaseSha256) throw new Error('旧版候选 SHA-256 不匹配')
  if (!Array.isArray(data.attachments)) throw new Error('旧版候选清单无效')
  validateTarget(data.source)
  const repo = new Repository(file, false, true)
  try {
    if (repo.legacyPermissionMode(data.source) !== data.source.legacyPermissionMode) throw new Error('旧版会话运行权限与数据库不一致')
  } finally { repo.close() }
  return { verified: true, messages: data.messages, attachments: data.attachments.length }
}
