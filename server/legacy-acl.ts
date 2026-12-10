import { createHash } from 'node:crypto'
import { copyFile, lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { folderRoles, type FolderGrants, type SessionRef } from '../src/domain.ts'
import { aclBinding, aclMarker, type AclBinding } from './acl-binding.ts'
import { verifiedLegacyBatch, verifyStoppedLegacySource, writeCandidate } from './legacy-stage.ts'
import { Repository } from './repository.ts'
import { databaseName, workspaceFileDigest } from './storage-snapshot.ts'
import { mergeNativeWorkspace } from './native-workspace-merge.ts'
import { captureLegacyDocuments, documentCapturePlan } from './legacy-documents.ts'
import { SessionDocuments } from './session-documents.ts'
import { boundedLegacyBody } from './legacy-reader.ts'
import { importLegacyPeerHistory, verifyImportedPeerHistory, type LegacyPeerHistoryProof, type LegacyPeerHistorySource } from './legacy-peer-history.ts'
import { accountCapturePlan } from './legacy-account-scope.ts'
import { captureLegacyPersonalCards, type LegacyPersonalSource } from './legacy-personal-cards.ts'
import { proveHostedCheckpoints } from './legacy-hosted-checkpoints.ts'
import { proveHostedGoals, type HostedGoalBinding, type HostedGoalProof, type legacyGoalTransfer } from './legacy-hosted-goals.ts'
import { proveHostedThreads, verifyHostedThread, type HostedThreadBinding, type HostedThreadProof } from './legacy-hosted-threads.ts'
import type { LegacyDeliverySource } from './legacy-delivery-source.ts'
import { reportLegacyPrivateScope, type LegacyPrivateCensus } from './legacy-private-scope.ts'
import { legacyTerminalOutboxSeal, stageLegacyTerminalOutbox, type LegacyTerminalSource } from './legacy-terminal-source.ts'

const format = 'lingnet-legacy-hosted-acl-v1'
const filename = 'legacy-acl.json'

function accountId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}
const emptyGrants = (): FolderGrants => ({ manage: [], edit: [], read: [] })

function readPlan(input: unknown) {
  const value = input as { target?: unknown; accounts?: unknown; superuserOnly?: unknown;
    privateDocuments?: unknown; privateCards?: unknown } | undefined
  const target = aclBinding(value?.target)
  if (!Array.isArray(value?.accounts) || value.accounts.length > 10_000 ||
    !Array.isArray(value.superuserOnly) || value.superuserOnly.length > 1024) throw new Error('权限映射要求账号表和仅超管分组表')
  const accounts = new Map<string, string>()
  const destinations = new Set<string>()
  for (const row of value.accounts) {
    const { source, target } = row ?? {}
    if (!accountId(source) || !accountId(target) || accounts.has(source) || destinations.has(target)) {
      throw new Error('账号映射必须一对一，且不能有重复或无效账号')
    }
    accounts.set(source, target)
    destinations.add(target)
  }
  const locked = new Set<string>()
  for (const id of value.superuserOnly) {
    if (!accountId(id) || locked.has(id)) throw new Error('仅超管分组表有重复或无效分组')
    locked.add(id)
  }
  return { target, accounts, locked, documents: documentCapturePlan(value.privateDocuments, accounts),
    cards: accountCapturePlan(value.privateCards, accounts, '私人卡片', /^LINGNET_LEGACY_CARD_TOKEN_[A-Z0-9_]{1,64}$/, true) }
}

async function capturePrivateSource(plan: ReturnType<typeof readPlan>, targets: SessionRef[], origin: string | undefined,
  env: NodeJS.ProcessEnv, cardsSource?: LegacyPersonalSource, node?: string, copyId?: string) {
  const documents = await captureLegacyDocuments(plan.documents, targets, origin, env)
  const { groups: cards, sourceSha256, verify } = await captureLegacyPersonalCards(plan.cards, targets, origin, env, cardsSource, node, copyId)
  const digest = (scopes: typeof plan.cards, groups: unknown) => createHash('sha256')
    .update(JSON.stringify({ scopes: scopes.map(({ source, owner, sessions }) => ({ source, owner, sessions })), groups })).digest('hex')
  const seal = {
    ...(plan.documents.length ? { documents: digest(plan.documents, documents) } : {}),
    ...(plan.cards.length ? { cards: digest(plan.cards, { cards, sourceSha256 }) } : {}),
  }
  return { documents, cards, sourceSha256, verify, seal }
}

function mapFolders(source: Awaited<ReturnType<typeof verifiedLegacyBatch>>['folders'], plan: ReturnType<typeof readPlan>) {
  const used = new Set([...plan.documents, ...plan.cards].map(row => row.source))
  const restricted = new Set<string>()
  const seen = new Set<string>()
  function mapAccount(id: string) {
    if (!accountId(id) || !plan.accounts.has(id)) throw new Error('旧权限中的账号缺少明确映射')
    used.add(id)
    return plan.accounts.get(id)!
  }
  const folders = source.map(({ source, acl }) => {
    const id = source?.id
    if (!accountId(id) || seen.has(id)) throw new Error('旧分组权限证据无效')
    seen.add(id)
    if (acl !== null && (!acl || typeof acl.owner !== 'string' ||
      (acl.configured !== undefined && typeof acl.configured !== 'boolean') ||
      (acl.defaultAudience !== undefined && (acl.configured !== false || acl.defaultAudience !== 'codeyun')) ||
      folderRoles.some(role => !Array.isArray(acl.grants?.[role])))) throw new Error('旧分组权限证据无效')
    const scoped = acl && folderRoles.some(role => acl.grants[role].length)
    if (scoped && acl?.configured === false) throw new Error('旧分组权限证据冲突')
    if (!scoped && plan.locked.has(id)) {
      restricted.add(id)
      return { id, owner: '', grants: emptyGrants(), source: source.source }
    }
    if (!acl || (!scoped && acl.configured === undefined) ||
      (acl.configured === false && plan.target.issuer === 'codeyun' && acl.defaultAudience !== 'codeyun')) {
      throw new Error('缺少可映射 ACL 的分组须明确设为仅超管可见')
    }
    if (acl.grants.manage.length && acl.grants.manage[0] !== acl.owner) throw new Error('旧版分组拥有者与管理名单不一致')
    const grants = emptyGrants()
    const assigned = new Set<string>()
    for (const role of folderRoles) for (const account of acl.grants[role]) {
      const target = mapAccount(account)
      if (assigned.has(target)) throw new Error('同一分组的映射权限互相冲突')
      assigned.add(target)
      grants[role].push(target)
    }
    // CodeHub's old entry requires a superuser even with a default folder ACL.
    return { id, owner: acl.owner ? mapAccount(acl.owner) : '', grants, source: source.source,
      legacyDefault: acl.configured === false && plan.target.issuer === 'codeyun' }
  })
  if (used.size !== plan.accounts.size || restricted.size !== plan.locked.size) throw new Error('权限映射包含不在本候选范围内的条目')
  return folders
}

async function checkTargetAccounts(plan: ReturnType<typeof readPlan>, adminToken: string) {
  if (!/^[\x21-\x7e]{1,4096}$/.test(adminToken)) throw new Error('请通过 LINGNET_TARGET_ADMIN_TOKEN 提供目标宿主超管令牌')
  const targets = [...plan.accounts.values()]
  if (targets.some(id => !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) >= 2n ** 63n)) {
    throw new Error('目标宿主账号必须使用有效的数字 ID')
  }
  const base = plan.target.verifier.replace(/\/$/, '') + '/accounts/'
  const blocked: { id: string; reason: 'missing' | 'inactive' | 'preview-denied' }[] = []
  const canonicalDenied: string[] = []
  const superusers: string[] = []
  async function check(id: string) {
    const response = await fetch(base + id, {
      headers: { Authorization: 'Bearer ' + adminToken, accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(4000),
    }).catch(() => { throw new Error('目标宿主账号核验接口不可用') })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new Error('目标宿主拒绝超管凭据')
      throw new Error('目标宿主账号核验接口不可用')
    }
    let value
    try { value = JSON.parse((await boundedLegacyBody(response.body, 4096)).toString('utf8')) }
    catch { throw new Error('目标宿主账号核验回执无效') }
    if (!value || value.issuer !== plan.target.issuer || value.id !== id || typeof value.exists !== 'boolean') {
      throw new Error('目标宿主账号核验回执与请求不符')
    }
    if (!value.exists) return { id, reason: 'missing' as const }
    if (
      ['active', 'preview', 'canonical', 'superuser'].some(field => typeof value[field] !== 'boolean') ||
      (value.canonical && !value.preview) || (value.preview && !value.active)) {
      throw new Error('目标宿主账号核验回执与请求不符')
    }
    return { id, active: value.active as boolean, preview: value.preview as boolean,
      canonical: value.canonical as boolean, superuser: value.superuser as boolean }
  }
  for (let index = 0; index < targets.length; index += 8) {
    for (const result of await Promise.all(targets.slice(index, index + 8).map(check))) {
      if (result.reason) blocked.push({ id: result.id, reason: result.reason })
      else if (!result.active) blocked.push({ id: result.id, reason: 'inactive' })
      else if (!result.preview) blocked.push({ id: result.id, reason: 'preview-denied' })
      else {
        if (!result.canonical) canonicalDenied.push(result.id)
        if (result.superuser) superusers.push(result.id)
      }
    }
  }
  const verified = blocked.length === 0
  return { verified, canonicalReady: verified && canonicalDenied.length === 0, issuer: plan.target.issuer,
    accounts: targets.length, blocked, canonicalDenied, superusers }
}

export async function auditLegacyAclAccounts(source: string, input: unknown, adminToken: string) {
  const plan = readPlan(input)
  const batch = await verifiedLegacyBatch(source, join(resolve(source), databaseName('demo')))
  mapFolders(batch.folders, plan)
  return checkTargetAccounts(plan, adminToken)
}

export async function auditLegacyPrivateScope(census: LegacyPrivateCensus, baseline?: { batch: string; mapping: unknown }) {
  const captured = await census()
  if (!baseline) return reportLegacyPrivateScope(captured)
  const batch = await verifiedLegacyBatch(baseline.batch, join(resolve(baseline.batch), databaseName('demo')))
  if (!batch.completeDirectory || !batch.sourceNode) throw new Error('私人范围对账要求全量目录候选')
  const plan = readPlan(baseline.mapping)
  mapFolders(batch.folders, plan)
  return reportLegacyPrivateScope(captured, { node: batch.sourceNode, targets: batch.targets, cards: plan.cards, documents: plan.documents })
}

export async function stageLegacyAcl(source: string, destination: string, input: unknown,
  env: NodeJS.ProcessEnv = process.env, auditAccounts = false, cardsSource?: LegacyPersonalSource) {
  const plan = readPlan(input)
  const original = join(resolve(source), databaseName('demo'))
  if (!(await lstat(original)).isFile()) throw new Error('旧版批量候选必须是普通数据库文件')
  return writeCandidate(destination, async copy => {
    await copyFile(original, copy)
    const batch = await verifiedLegacyBatch(source, copy)
    const folders = mapFolders(batch.folders, plan)
    const accountAudit = auditAccounts ? await checkTargetAccounts(plan, env.LINGNET_TARGET_ADMIN_TOKEN ?? '') : undefined
    if (accountAudit && !accountAudit.verified) throw new Error('目标宿主有不可访问的映射账号，请先运行 audit-legacy-acl-accounts')
    const { documents, cards, sourceSha256: privateCardSourceSha256, verify, seal } =
      await capturePrivateSource(plan, batch.targets, batch.sourceOrigin, env, cardsSource, batch.sourceNode)
    Repository.sealLegacyAcl(copy, plan.target, batch.evidenceSha256, folders, documents,
      { groups: cards, sourceSha256: privateCardSourceSha256 }, plan.accounts, seal)
    await verify?.()
    const counts = { memos: 0, excerpts: 0 }
    for (const group of cards) for (const card of group.cards) {
      if (card.kind === 'memo') counts.memos++
      else counts.excerpts++
    }
    const result = { mode: 'acl-rehearsal', issuer: plan.target.issuer,
      sessions: batch.sessions, folders: folders.length, accounts: plan.accounts.size, superuserOnly: plan.locked.size,
      ...(folders.some(folder => folder.source === 'archive' && folder.legacyDefault) ? { archiveAudience: 'codeyun' } : {}),
      ...(batch.directoryOnly ? { directoryOnly: true } : {}),
      ...(documents.length ? { privateDocuments: documents.reduce((count, row) => count + row.items.length, 0) } : {}),
      ...(cards.length ? { privateCards: counts } : {}) }
    return { manifest: { format, target: plan.target, sourceSha256: batch.databaseSha256,
      ...(privateCardSourceSha256 ? { privateCardSourceSha256 } : {}),
      ...(seal.documents || seal.cards ? { privateSourceSeal: seal } : {}),
      evidenceSha256: batch.evidenceSha256, ...result }, result: accountAudit ? { ...result, accountAudit } : result }
  }, filename)
}

export async function checkedLegacyAcl<Result = undefined>(destination: string, copy?: string,
  read?: (repo: Repository, seal: { databaseSha256: string; sourceSha256: string; evidenceSha256: string },
    binding: AclBinding) => Result | Promise<Result>) {
  const root = resolve(destination)
  const manifest = join(root, filename)
  const stat = await lstat(manifest)
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('权限预演清单无效')
  const data = JSON.parse(await readFile(manifest, 'utf8'))
  if (data?.format !== format || !/^[a-f\d]{64}$/.test(data.databaseSha256 ?? '')) throw new Error('权限预演清单无效')
  if (data.privateCardSourceSha256 !== undefined &&
    (typeof data.privateCardSourceSha256 !== 'string' || !/^[a-f\d]{64}$/.test(data.privateCardSourceSha256) ||
      data.privateCards === undefined)) throw new Error('权限预演私人卡片快照摘要无效')
  const binding = aclBinding(data.target)
  const database = copy ?? join(root, databaseName('demo'))
  if (await workspaceFileDigest(database) !== data.databaseSha256) throw new Error('权限预演数据库 SHA-256 不匹配')
  const repo = new Repository(database, false, true, false, true, binding)
  let result: Result | undefined
  try {
    const directory = repo.overview()
    if (directory.folders.length !== data.folders || directory.sessions.length !== data.sessions ||
      repo.legacyBatchEvidence() !== data.evidenceSha256) throw new Error('权限预演对账数据不一致')
    if (data.privateDocuments !== undefined && (!Number.isSafeInteger(data.privateDocuments) ||
      !SessionDocuments.available(repo.db) || new SessionDocuments(repo.db, true).count() !== data.privateDocuments)) {
      throw new Error('权限预演私人文件引用对账数据不一致')
    }
    if (data.privateCards !== undefined) {
      const { memos, excerpts } = repo.legacyPrivateCardCounts()
      if (data.privateCards?.memos !== memos || data.privateCards?.excerpts !== excerpts) {
        throw new Error('权限预演私人卡片对账数据不一致')
      }
    }
    if (repo.legacyPrivateCardSource() !== data.privateCardSourceSha256) throw new Error('权限预演私人卡片来源摘要与数据库不一致')
    if (!isDeepStrictEqual(repo.legacyPrivateScopeSeal(), data.privateSourceSeal)) {
      throw new Error('权限预演私人迁移范围摘要与数据库不一致')
    }
    if (read) result = await read(repo, data, binding)
  } finally { repo.close() }
  return { binding, data, result }
}

export async function verifyLegacyAcl(destination: string) {
  const { binding, data } = await checkedLegacyAcl(destination)
  return { verified: true, issuer: binding.issuer, sessions: data.sessions, folders: data.folders,
    ...(data.privateDocuments === undefined ? {} : { privateDocuments: data.privateDocuments as number }),
    ...(data.privateCards === undefined ? {} : { privateCards: data.privateCards as { memos: number; excerpts: number } }) }
}

export async function stageLegacyWriteRehearsal(source: string, destination: string) {
  const original = join(resolve(source), databaseName('demo'))
  if (!(await lstat(original)).isFile()) throw new Error('权限候选须为普通数据库文件')
  return writeCandidate(destination, async copy => {
    await copyFile(original, copy)
    const { binding, data } = await checkedLegacyAcl(source, copy)
    if (data.directoryOnly === true) throw new Error('分组目录候选不含会话投递回执')
    const reservations = Repository.sealLegacyWriteRehearsal(copy, binding, data.evidenceSha256)
    const result = { mode: 'write-rehearsal', issuer: binding.issuer, sessions: data.sessions, reservations }
    return { manifest: { format: 'lingnet-legacy-hosted-write-v1', target: binding,
      sourceSha256: data.databaseSha256, evidenceSha256: data.evidenceSha256, ...result }, result }
  }, 'legacy-write.json')
}

const hostedTakeoverFilename = 'legacy-hosted-takeover.json'
const hostedTakeoverFormat = 'lingnet-legacy-hosted-takeover-v1'
const goalSeal = (proof: HostedGoalProof) => ({
  count: proof.bindings.length, maintenanceBindings: proof.triggers.length,
  sha256: createHash('sha256').update(JSON.stringify(proof)).digest('hex'),
})

const threadSeal = (proof: HostedThreadProof) => ({
  bound: proof.bindings.length, deferred: proof.bindings.filter(binding => binding.source).length, unverified: proof.unverified,
  sha256: createHash('sha256').update(JSON.stringify(proof)).digest('hex'),
})

interface HostedGoalSource {
  batch: string
  legacyDir: string
  origin: string
  token: string
  stoppedDelivery: LegacyDeliverySource
  terminals?: LegacyTerminalSource
  transfer?: ReturnType<typeof legacyGoalTransfer>
  peerHistory?: LegacyPeerHistorySource
}

export async function stageLegacyHostedTakeover(source: string, destination: string, sourceStopped: boolean,
  targets: SessionRef[] = [], settings = process.env, sameHostNativeBackup?: string, goals?: HostedGoalSource) {
  if (!sourceStopped) throw new Error('原生接管要求旧版来源已停止投递')
  const original = join(resolve(source), databaseName('demo'))
  if (!(await lstat(original)).isFile()) throw new Error('权限候选须为普通数据库文件')
  return writeCandidate(destination, async copy => {
    await copyFile(original, copy)
    const { binding, data } = await checkedLegacyAcl(source, copy)
    if (data.directoryOnly === true) throw new Error('分组目录候选不含会话投递回执')
    const batch = goals && await verifiedLegacyBatch(goals.batch, join(resolve(goals.batch), databaseName('demo')))
    if (batch && (!batch.completeDirectory || !batch.sourceNode || batch.databaseSha256 !== data.sourceSha256 ||
        batch.evidenceSha256 !== data.evidenceSha256)) throw new Error('目标接管要求匹配的完整旧版目录候选')
    const stopped = goals && batch?.sourceNode ? await goals.stoppedDelivery(batch.targets, batch.sourceNode) : undefined
    if (batch && (!stopped?.copyId || stopped.sha256 !== batch.deliverySourceSha256 ||
        (batch.stoppedCopyId && stopped.copyId !== batch.stoppedCopyId))) {
      throw new Error('目标接管要求同一旧版停写投递快照')
    }
    Repository.sealLegacyWriteRehearsal(copy, binding, data.evidenceSha256, true, data.databaseSha256, !!batch?.stoppedCopyId)
    if (targets.length) {
      const sealed = new Repository(copy, false, true, false, true, binding)
      let inputs
      try { inputs = targets.map(target => sealed.hostedCheckpointSource(target)) }
      finally { sealed.close() }
      const proofs = await proveHostedCheckpoints(source, destination, inputs, settings)
      Repository.sealHostedCheckpointProofs(copy, proofs)
    }
    if (sameHostNativeBackup) await mergeNativeWorkspace(copy, sameHostNativeBackup)
    if (goals && batch?.sourceNode && stopped?.copyId) {
      if (goals.terminals) stageLegacyTerminalOutbox(copy, await goals.terminals(batch.sourceNode, stopped.copyId))
      const sealed = new Repository(copy, false, true, false, true, binding)
      try {
        const proof = await proveHostedGoals(goals.legacyDir, destination, goals.origin, goals.token, batch.sourceNode, stopped.copyId,
          batch.targets, target => sealed.hostedGoalSupplier(target), settings, goals.transfer)
        Repository.sealHostedGoalProof(copy, proof)
        const candidates = sealed.hostedQuietThreadSources(batch.targets)
        Repository.sealHostedThreadProof(copy, await proveHostedThreads(goals.legacyDir, destination, batch.sourceNode, stopped.copyId,
          candidates, settings))
      } finally { sealed.close() }
    }
    let peerHistory: LegacyPeerHistoryProof | undefined
    if (goals?.peerHistory) {
      if (!batch?.sourceNode || !stopped?.copyId || !batch.stoppedCopyId) throw new Error('节点聊天接管要求已停派的原节点身份')
      const writer = new DatabaseSync(copy)
      try {
        writer.exec('PRAGMA foreign_keys=ON')
        peerHistory = await importLegacyPeerHistory(writer, goals.peerHistory, batch.sourceNode, true)
        if (writer.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
          throw new Error('无法验封含节点历史的原生工作区')
        }
      } finally { writer.close() }
    }
    const repo = new Repository(copy, false, true, false, true, binding)
    try {
      const result = { mode: 'native-takeover', issuer: binding.issuer, ...repo.legacyHostedTakeoverSource(binding) }
      const checkpoints = repo.hostedCheckpointSeal()
      const goalProof = repo.hostedGoalProof()
      const goals = goalProof && goalSeal(goalProof)
      const threadProof = repo.hostedThreadProof()
      const threads = threadProof && threadSeal(threadProof)
      const terminalOutbox = legacyTerminalOutboxSeal(repo.db)
      return { manifest: { format: hostedTakeoverFormat, target: binding,
        sourceSha256: data.databaseSha256, evidenceSha256: data.evidenceSha256, ...result, ...(checkpoints ? { checkpoints } : {}),
        ...(goals ? { goals } : {}), ...(threads ? { threads } : {}), ...(terminalOutbox ? { terminalOutbox } : {}),
        ...(peerHistory ? { peerHistory } : {}) },
        result: { ...result, ...(checkpoints ? { checkpoints: checkpoints.count } : {}), ...(goals ? { goals } : {}),
          ...(threads ? { threads } : {}), ...(terminalOutbox ? { terminalOutbox } : {}), ...(peerHistory ? { peerHistory } : {}) } }
    } finally { repo.close() }
  }, hostedTakeoverFilename, 'native')
}

async function checkedHostedTakeover(destination: string) {
  const root = resolve(destination)
  const manifest = join(root, hostedTakeoverFilename)
  const stat = await lstat(manifest)
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('原生接管清单无效')
  const data = JSON.parse(await readFile(manifest, 'utf8'))
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f\d]{64}$/.test(value)
  if (data?.format !== hostedTakeoverFormat || data.mode !== 'native-takeover' ||
      ![data.databaseSha256, data.evidenceSha256, data.sourceSha256].every(digest)) throw new Error('原生接管清单无效')
  const binding = aclBinding(data.target)
  if (data.issuer !== binding.issuer) throw new Error('原生接管清单与宿主不符')
  const database = join(root, databaseName('native'))
  if (!(await lstat(database)).isFile() || await workspaceFileDigest(database) !== data.databaseSha256) {
    throw new Error('原生接管工作区 SHA-256 不匹配')
  }
  const repo = new Repository(database, false, true, false, true, binding)
  try {
    const counts = repo.legacyHostedTakeoverSource(binding)
    const checkpoints = repo.hostedCheckpointSeal()
    const goalProof = repo.hostedGoalProof()
    const goals = goalProof && goalSeal(goalProof)
    const threadProof = repo.hostedThreadProof()
    const threads = threadProof && threadSeal(threadProof)
    const terminalOutbox = legacyTerminalOutboxSeal(repo.db)
    const peerHistory = data.peerHistory === undefined ? undefined : verifyImportedPeerHistory(repo.db, data.peerHistory)
    const storedSource = repo.hostedTakeoverSourceDigest()
    if (repo.legacyBatchEvidence() !== data.evidenceSha256 ||
        (storedSource !== undefined && storedSource !== data.sourceSha256) ||
        JSON.stringify(checkpoints) !== JSON.stringify(data.checkpoints) ||
        !isDeepStrictEqual(goals, data.goals) ||
        !isDeepStrictEqual(threads, data.threads) || !isDeepStrictEqual(terminalOutbox, data.terminalOutbox) ||
        Object.entries(counts).some(([key, value]) => !isDeepStrictEqual(data[key], value))) throw new Error('原生接管数据与清单不符')
    return { binding, database, counts: { ...counts, ...(checkpoints ? { checkpoints: checkpoints.count } : {}),
      ...(goals ? { goals } : {}), ...(threads ? { threads } : {}), ...(terminalOutbox ? { terminalOutbox } : {}),
      ...(peerHistory ? { peerHistory } : {}) },
      evidence: data.evidenceSha256 as string, source: storedSource, goalProof, threadProof }
  } finally { repo.close() }
}

export async function verifyLegacyHostedTakeover(destination: string, baseline?: {
  acl: string; batch: string; stoppedDelivery?: LegacyDeliverySource; stoppedSource?: { origin: string; token: string }
  stoppedPrivate?: { mapping: unknown; env: NodeJS.ProcessEnv; cardsSource?: LegacyPersonalSource }
  stoppedPrivateCensus?: LegacyPrivateCensus
  stoppedTerminals?: LegacyTerminalSource
}) {
  const { binding, counts, evidence, source, goalProof, threadProof } = await checkedHostedTakeover(destination)
  if (baseline) {
    const { binding: aclHost, data: acl } = await checkedLegacyAcl(baseline.acl)
    const batch = await verifiedLegacyBatch(baseline.batch, join(resolve(baseline.batch), databaseName('demo')))
    if (!batch.completeDirectory) throw new Error('完整接管验封要求全量目录候选')
    if (!batch.sourceNode || aclMarker(binding) !== aclMarker(aclHost) ||
      acl.sourceSha256 !== batch.databaseSha256 || acl.evidenceSha256 !== batch.evidenceSha256 ||
      evidence !== batch.evidenceSha256 || source !== acl.databaseSha256 || counts.sessions !== batch.sessions) {
      throw new Error('完整接管候选、宿主权限候选和全量目录封存不匹配')
    }
    if (counts.peerHistory && counts.peerHistory.nodeId !== batch.sourceNode) throw new Error('节点聊天候选与原节点身份不符')
    if (baseline.stoppedSource && !baseline.stoppedDelivery) throw new Error('停写镜像对账需要对应的旧版只读投递快照')
    if (batch.stoppedCopyId && (!baseline.stoppedSource || !baseline.stoppedDelivery)) {
      throw new Error('停写候选的完整验封须核对原镜像和投递快照')
    }
    if (baseline.stoppedPrivate && !baseline.stoppedSource) throw new Error('停写私人数据对账需要旧版只读镜像')
    if (baseline.stoppedPrivateCensus && !baseline.stoppedSource) throw new Error('停写私人范围对账需要旧版只读镜像')
    const privatePlan = baseline.stoppedPrivate && readPlan(baseline.stoppedPrivate.mapping)
    if (privatePlan && aclMarker(privatePlan.target) !== aclMarker(binding)) throw new Error('停写私人数据映射与接管宿主不符')
    const stopped = await baseline.stoppedDelivery?.(batch.targets, batch.sourceNode)
    if (goalProof && baseline.stoppedDelivery && (goalProof.node !== batch.sourceNode || goalProof.copyId !== stopped?.copyId)) {
      throw new Error('目标证据和停写投递快照来自不同副本')
    }
    if (threadProof && (threadProof.node !== batch.sourceNode || threadProof.copyId !== stopped?.copyId)) {
      throw new Error('原生历史记录和停写投递快照来自不同副本')
    }
    if (stopped && stopped.sha256 !== batch.deliverySourceSha256) throw new Error('停写后的旧版投递状态与封存不一致，请重做迁移候选')
    if (baseline.stoppedTerminals) {
      if (!stopped?.copyId || !counts.terminalOutbox) throw new Error('候选缺少一代停写终端队列封存')
      const { seal } = await baseline.stoppedTerminals(batch.sourceNode, stopped.copyId)
      if (!isDeepStrictEqual(seal, counts.terminalOutbox)) throw new Error('停写后的旧版终端队列与候选不一致')
    }
    if (baseline.stoppedPrivateCensus) {
      const snapshot = await baseline.stoppedPrivateCensus()
      if (!stopped?.copyId || snapshot.copyId !== stopped.copyId) {
        throw new Error('私人数据清点与投递快照必须来自同一份迁移副本')
      }
      const census = reportLegacyPrivateScope(snapshot, {
        node: batch.sourceNode, targets: batch.targets, cards: privatePlan?.cards ?? [], documents: privatePlan?.documents ?? [],
      })
      if (!census.complete) throw new Error(`停写后的私人数据有 ${census.gaps} 个范围未覆盖，请用 audit-legacy-private-scope 清点`)
      if (census.documents !== (acl.privateDocuments ?? 0) || census.memos !== (acl.privateCards?.memos ?? 0) ||
        census.excerpts !== (acl.privateCards?.excerpts ?? 0)) {
        throw new Error('停写后的私人数据条数与权限候选不一致，请重做权限候选')
      }
    }
    const checkMirror = baseline.stoppedSource && stopped &&
      await verifyStoppedLegacySource(baseline.stoppedSource.origin, baseline.stoppedSource.token, batch, stopped)
    if (baseline.stoppedSource && (acl.privateDocuments !== undefined || acl.privateCards !== undefined || acl.privateSourceSeal || baseline.stoppedPrivate)) {
      if (!acl.privateSourceSeal) throw new Error('旧候选缺少私人数据停写摘要，请重做权限候选')
      if (!baseline.stoppedPrivate) throw new Error('停写私人数据对账需要原权限映射 --private-mapping')
      const { env, cardsSource } = baseline.stoppedPrivate
      const { origin, token } = baseline.stoppedSource
      const plan = privatePlan!
      const observed = await capturePrivateSource(plan, batch.targets, new URL(origin).origin,
        { ...env, LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: token },
        plan.cards.some(account => !account.tokenEnv) ? cardsSource : undefined, batch.sourceNode, stopped?.copyId)
      if (!isDeepStrictEqual(observed.seal, acl.privateSourceSeal)) {
        throw new Error('停写后的私人备忘、摘录或文件引用与封存不一致，请重做权限候选')
      }
      await observed.verify?.()
      await checkMirror?.()
    }
    return { verified: true, issuer: binding.issuer, ...counts, completeDirectory: true, sourceNode: batch.sourceNode,
      entrySamples: batch.entrySamples,
      ...(baseline.stoppedDelivery ? { stoppedDeliveryMatches: true } : {}),
      ...(baseline.stoppedTerminals ? { stoppedTerminalOutboxMatches: true } : {}),
      ...(baseline.stoppedSource ? { stoppedSourceMatches: true } : {}),
      ...(baseline.stoppedPrivate ? { stoppedPrivateMatches: true } : {}),
      ...(baseline.stoppedPrivateCensus ? { stoppedPrivateScopeComplete: true } : {}) }
  }
  return { verified: true, issuer: binding.issuer, ...counts }
}

export async function activateLegacyHostedTakeover(destination: string, binding: AclBinding,
  checkGoal?: (goal: HostedGoalBinding) => Promise<void>, checkThread?: (thread: HostedThreadBinding) => Promise<void>) {
  const database = join(resolve(destination), databaseName('native'))
  if (!(await lstat(database)).isFile()) throw new Error('原生接管要求已封存的普通数据库文件')
  if (Repository.legacyHostedTakeoverActivated(database, binding)) return
  const sealed = await checkedHostedTakeover(destination)
  if (aclMarker(sealed.binding) !== aclMarker(binding)) throw new Error('原生接管候选与运行宿主不符')
  for (const goal of sealed.goalProof?.bindings ?? []) {
    if (!checkGoal) throw new Error('启动前必须复核原生目标目录及进度')
    if (goal.thread) await verifyHostedThread(goal.thread)
    await checkGoal(goal)
  }
  for (const thread of sealed.threadProof?.bindings ?? []) {
    if (!checkThread) throw new Error('启动前必须复核原生历史记录')
    await checkThread(thread)
  }
  Repository.activateLegacyHostedTakeover(database, binding, sealed.evidence)
}

export async function nativeRehearsalInput(source: string, target: SessionRef) {
  const checked = await checkedLegacyAcl(source, undefined, repo => {
    const session = repo.conversation(target).session
    const sourceKind = repo.folderSource(session.folder)
    if (sourceKind === 'terminal' || sourceKind === 'automatic') throw new Error('旧终端和自动会话不能作为网页投递接管')
    if (!repo.legacyReceiptCoverage()) throw new Error('原生演练要求已采集完整投递回执')
    const { checkpoint, plan, attachments } = repo.legacyCheckpoint(target)
    if (plan.action === 'hold') throw new Error(plan.reason)
    if (typeof plan.previewPrompt !== 'string') throw new Error('续流检查点没有可演练的输入')
    const files = plan.includeAttachments ? attachments.map(item => {
      const file = repo.attachment(item.id)
      if (!file || file.bytes.length !== item.size) throw new Error('续流附件与候选清单不符')
      return file
    }) : []
    return { checkpoint, plan, files, cwd: session.cwd }
  })
  return { ...checked.result!, issuer: checked.binding.issuer, evidence: checked.data.evidenceSha256 as string }
}
