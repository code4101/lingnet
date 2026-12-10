import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { harnesses, keyOf, type SessionRef } from '../src/domain.ts'
import { stageStoppedNativeThreads } from './legacy-hosted-threads.ts'
import { isolatedEvidenceHome } from './legacy-native-evidence.ts'
import { Repository } from './repository.ts'
import { runtimeLabels } from './runtime-combination.ts'
import { verifiedWorkspaceSnapshot, workspaceFileDigest } from './storage-snapshot.ts'
import { publishWebRollbackArtifact } from './legacy-web-rollback.ts'
import { checkedLegacyAcl } from './legacy-acl.ts'

const nativeHomes = [['CODEX_HOME', '.codex'], ['CLAUDE_CONFIG_DIR', '.claude'], ['DSH_HOME', '.dsh']] as const
const sourceProfile = /^LINGNET_(CODEX|CLAUDE|DSH)(?:_SUPPLIER_[A-Z0-9_-]+)?_HOME$/
const maxBytes = 128 * 1024 * 1024

async function separateFromRunningProfiles(home: string, settings: NodeJS.ProcessEnv) {
  const shared = nativeHomes.flatMap(([key, directory]) => [process.env[key], settings[key], join(homedir(), directory)])
  const configured = Object.entries(settings).filter(([name]) => sourceProfile.test(name)).map(([, path]) => path)
  for (const path of [...shared, ...configured]) {
    if (!path) continue
    const profile = await realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (profile && [relative(profile, home), relative(home, profile)]
      .some(part => !part || (!isAbsolute(part) && !/^\.\.(?:[\\/]|$)/.test(part)))) {
      throw new Error('回切事务须使用独立的旧版运行目录')
    }
  }
}

async function nativeRollbackSnapshot(backup: string, sourceStopped: boolean) {
  if (!sourceStopped) throw new Error('须先停止二代写入再复制原生线程')
  const { snapshot, inventory } = await verifiedWorkspaceSnapshot(backup)
  if (inventory.mode !== 'native') throw new Error('原生线程回切须使用原生工作区备份')
  return { snapshot, sha256: inventory.sha256 }
}

function threadLineage(repository: Repository, session: SessionRef) {
  const thread = repository.nativeThread(session)
  return thread ? [...repository.nativeThreadPredecessors(session), thread] : []
}

async function readRollbackBindings<T>(snapshot: string, acl: string | undefined, read: (repository: Repository) => T) {
  if (acl) {
    const { result } = await checkedLegacyAcl(acl, undefined, async (_baseline, seal, binding) => {
      const repository = new Repository(snapshot, false, true, false, true, binding)
      try {
        if (repository.hostedTakeoverSourceDigest() !== seal.databaseSha256 ||
            repository.legacyBatchEvidence() !== seal.evidenceSha256) throw new Error('原生备份与 ACL 基线锚点不匹配')
        return read(repository)
      } finally { repository.close() }
    })
    return result!
  }
  const repository = new Repository(snapshot, false, true)
  try { return read(repository) } finally { repository.close() }
}

async function rollbackSources(session: SessionRef, lineage: ReturnType<typeof threadLineage>, settings: NodeJS.ProcessEnv) {
  if (new Set(lineage.map(row => row.nativeId)).size !== lineage.length) {
    throw new Error('会话多次进入同一原生线程，无法按线程顺序回切')
  }
  const label = runtimeLabels[session.ai]
  return Promise.all(lineage.map(async ({ nativeId, supplier }) => {
    const profile = supplier ? label + '_SUPPLIER_' + supplier.toUpperCase() : label
    const configured = settings[`LINGNET_${profile}_HOME`]
    if (!configured || !isAbsolute(configured)) throw new Error('缺少备份会话绑定的原生运行目录：' + profile)
    return { row: { target: { ai: session.ai, id: nativeId }, supplier: supplier ?? null }, source: await realpath(configured) }
  }))
}

function threadReport(session: SessionRef, reports: Awaited<ReturnType<typeof stageStoppedNativeThreads>>, workspaceSha256: string) {
  const active = reports.at(-1)!
  return { session, ...active, workspaceSha256, ...(reports.length > 1 ? { predecessors: reports.slice(0, -1) } : {}) }
}

export async function stageLegacyNativeRollback(backup: string, session: SessionRef, destination: string, sourceStopped: boolean,
  settings: NodeJS.ProcessEnv = process.env, acl?: string) {
  const { snapshot, sha256 } = await nativeRollbackSnapshot(backup, sourceStopped)
  const lineage = await readRollbackBindings(snapshot, acl, repository => threadLineage(repository, session))
  if (!lineage.length) throw new Error('原生备份缺少该会话的底层线程')
  const sources = await rollbackSources(session, lineage, settings)
  const home = await isolatedEvidenceHome(destination, backup, sources.at(-1)!.source)
  await separateFromRunningProfiles(home, settings)
  if (await workspaceFileDigest(snapshot) !== sha256) throw new Error('原生备份在校验期间变化')
  const reports = await stageStoppedNativeThreads(sources.map(source => ({ ...source, home })), new AbortController().signal)
  return threadReport(session, reports, sha256)
}

async function readRollbackFile(path: string, limit: number) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > limit) throw new Error('回切输入须为大小合规的普通文件')
  const bytes = await readFile(path)
  if (bytes.length > limit) throw new Error('回切输入超出容量')
  return { bytes, data: JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) }
}

/** Stage native continuity for an exact exported web bundle. The manifest is published last. */
export async function stageLegacyWebNativeRollback(backup: string, bundleFile: string, profileFile: string, output: string,
  sourceStopped: boolean, settings: NodeJS.ProcessEnv = process.env, acl?: string) {
  const { snapshot, sha256 } = await nativeRollbackSnapshot(backup, sourceStopped)
  const { bytes, data: bundle } = await readRollbackFile(bundleFile, maxBytes)
  if (bundle?.format !== 'lingnet-web-session-rollback-v1' || bundle.sourceWorkspaceSha256 !== sha256 ||
      !Array.isArray(bundle.sessions)) throw new Error('网页回切包与原生备份不匹配')
  const { data: profiles } = await readRollbackFile(profileFile, 16 * 1024)
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles) ||
      Object.entries(profiles).some(([key, value]) => !harnesses.some(ai => ai === key) ||
        typeof value !== 'string' || !isAbsolute(value))) throw new Error('旧版运行目录映射无效')
  const cases = await readRollbackBindings(snapshot, acl, repository => {
    const sessionKeys = new Set<string>()
    const nativeOwners = new Map<string, string>()
    const selected = []
    for (const entry of bundle.sessions) {
      const ai = harnesses.find(ai => ai === entry?.ai)
      if (!ai || typeof entry.id !== 'string' || !/^[a-z0-9][\w.-]{0,159}$/i.test(entry.id) ||
          !Array.isArray(entry.completed)) throw new Error('网页回切包的会话范围无效')
      const session = { ai, id: entry.id }
      const sessionKey = keyOf(session)
      if (sessionKeys.has(sessionKey)) throw new Error('网页回切包包含重复会话')
      sessionKeys.add(sessionKey)
      const lineage = threadLineage(repository, session)
      if (!entry.completed.length && !lineage.length) continue
      if (!lineage.length) throw new Error('已完成会话缺少原生线程：' + keyOf(session))
      if (entry.base > 0 && !entry.prefixSha256) throw new Error('网页回切包缺少旧版原始历史摘要：' + keyOf(session))
      for (const thread of lineage) {
        const key = keyOf({ ai, id: thread.nativeId })
        if (nativeOwners.has(key)) throw new Error('网页回切范围包含重叠的原生线程：' + key)
        nativeOwners.set(key, sessionKey)
      }
      selected.push({ session, lineage })
    }
    for (const [key, owner] of nativeOwners) {
      if (key !== owner && sessionKeys.has(key)) throw new Error('原生线程与另一个网页会话重叠：' + key)
    }
    return selected
  })
  const homes = new Map(await Promise.all([...new Set(cases.map(row => row.session.ai))].map(async ai => {
    const home = await isolatedEvidenceHome(profiles[ai], backup, output)
    await isolatedEvidenceHome(home, backup, bundleFile)
    await separateFromRunningProfiles(home, settings)
    return [ai, home] as const
  })))
  const grouped = await Promise.all(cases.map(async ({ session, lineage }) =>
    (await rollbackSources(session, lineage, settings)).map(source => ({ ...source, home: homes.get(session.ai)! }))))
  if (await workspaceFileDigest(snapshot) !== sha256) throw new Error('原生备份在校验期间变化')
  const staged = await stageStoppedNativeThreads(grouped.flat(), new AbortController().signal)
  if (await workspaceFileDigest(snapshot) !== sha256) throw new Error('原生备份在复制期间变化')
  let offset = 0
  const reports = cases.map(({ session, lineage }) => {
    const report = threadReport(session, staged.slice(offset, offset + lineage.length), sha256)
    offset += lineage.length
    return report
  })
  const bundleSha256 = createHash('sha256').update(bytes).digest('hex')
  const payload = JSON.stringify({ format: 'lingnet-web-native-rollback-v1', bundleSha256, workspaceSha256: sha256, reports })
  if (Buffer.byteLength(payload) > maxBytes) throw new Error('原生回切清单超过 128 MiB')
  await publishWebRollbackArtifact(output, payload)
  return { sessions: reports.length, threads: staged.length, bundleSha256, workspaceSha256: sha256 }
}
