import { lstat, readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { harnesses, keyOf, type Harness, type SessionRef } from '../src/domain.ts'
import { legacyDeliverySessionLimit, type LegacyDeliveryRow, type LegacyDeliverySource } from './legacy-delivery-source.ts'
import { pendingLegacyRows } from './legacy-outbox.ts'
import { LegacyArchivePaginationMoved, type LegacyReader } from './legacy-reader.ts'
import { ServiceError } from './service-error.ts'

type CatalogReader = Pick<LegacyReader, 'migrationDirectory' | 'migrationNodeId' | 'migrationActivity'>
type Blocker = 'running' | 'shared-runtime-running' | 'directory-changed' | 'delivery-changed' | 'queue-not-quiescent' | 'parent-blocked'
type SharedActivity = { node: string; running: ReadonlySet<string>; unassignedRuntimes: readonly Harness[] }

export async function readSharedMigrationActivity(file: string): Promise<SharedActivity> {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('共用运行器核对报告须为普通 JSON 文件')
  const report = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
  if (typeof report?.node !== 'string' || !identifier.test(report.node) || !Array.isArray(report.blocked) ||
    !Array.isArray(report.unassignedRuntimes) || report.unassignedRuntimes.some((ai: Harness) => !harnesses.includes(ai)) ||
    report.blocked.some((entry: unknown) => {
      const row = entry as { target?: SessionRef; reasons?: unknown }
      return !row?.target || !harnesses.includes(row.target.ai) || typeof row.target.id !== 'string' ||
        !identifier.test(row.target.id) || !Array.isArray(row.reasons) || row.reasons.some(value => typeof value !== 'string')
    })) throw new Error('共用运行器核对报告格式无效，请重新运行预检')
  return { node: report.node, unassignedRuntimes: report.unassignedRuntimes, running: new Set(report.blocked.filter((row: { reasons: string[] }) =>
    row.reasons.includes('running')).map((row: { target: SessionRef }) => keyOf(row.target))) }
}

export async function auditLegacyMigration(reader: CatalogReader, delivery: LegacyDeliverySource, shared?: SharedActivity) {
  const node = await reader.migrationNodeId()
  if (shared?.node === node) throw new ServiceError(409, '共用运行器核对报告必须来自另一节点')
  let archivePaginationRetries = 0
  const readDirectory = async () => {
    for (let retries = 0; ; retries++) {
      try { return await reader.migrationDirectory(true) }
      catch (error) {
        if (!(error instanceof LegacyArchivePaginationMoved) || retries === 2) throw error
        archivePaginationRetries++
      }
    }
  }
  const initialActivity = await reader.migrationActivity()
  const initial = await readDirectory()
  const targets = initial.sessions.map(({ ai, id }) => ({ ai, id }))
  const snapshot = async () => {
    const rows = new Map<string, LegacyDeliveryRow>()
    for (let index = 0; index < targets.length; index += 1024) {
      const selection = targets.slice(index, index + 1024)
      const result = await delivery(selection, node)
      for (const target of selection) {
        const key = keyOf(target)
        const row = result.sessions.get(key)
        if (!row) throw new ServiceError(409, '旧版投递快照未覆盖完整目录')
        rows.set(key, row)
      }
    }
    return rows
  }
  const first = await snapshot()
  const second = await snapshot()
  const current = await readDirectory()
  const currentActivity = await reader.migrationActivity()
  const localRunning = new Map([...initialActivity.sessions, ...currentActivity.sessions].map(target => [keyOf(target), target]))
  const unassignedRuntimes = harnesses.filter(ai =>
    initialActivity.unassignedRuntimes.includes(ai) || currentActivity.unassignedRuntimes.includes(ai))
  const sharedUnassignedRuntimes = shared?.unassignedRuntimes ?? []
  if (await reader.migrationNodeId() !== node) throw new ServiceError(409, '旧版在线节点在核对期间变化')

  const initialKeys = new Set(targets.map(keyOf))
  const currentRows = new Map(current.sessions.map(row => [keyOf(row), row]))
  const blocked = new Map<string, { target: SessionRef; reasons: Blocker[] }>()
  const block = (target: SessionRef, reason: Blocker) => {
    const key = keyOf(target)
    const record = blocked.get(key) ?? { target, reasons: [] }
    record.reasons.push(reason)
    blocked.set(key, record)
  }
  let queued = 0, receipts = 0
  const stoppedQueuePreview = { requiresHold: 0, stillUnresolved: 0 }
  for (const row of initial.sessions) {
    const target = { ai: row.ai, id: row.id }
    const key = keyOf(target)
    const latest = currentRows.get(key)
    if (!isDeepStrictEqual(row, latest)) block(target, 'directory-changed')
    if (row.status === 'busy' || latest?.status === 'busy' || localRunning.has(key)) block(target, 'running')
    if (shared?.running.has(key)) block(target, 'shared-runtime-running')
    const observed = second.get(key)!
    if (!isDeepStrictEqual(first.get(key), observed)) block(target, 'delivery-changed')
    queued += observed.view.items.filter(item => item.state !== 'sent').length
    receipts += observed.receipts.length
    try { pendingLegacyRows(observed.view, target) }
    catch (error) {
      if (!(error instanceof ServiceError)) throw error
      block(target, 'queue-not-quiescent')
      // Separate queues allowed by the stopped-source policy from rows that
      // also need new settlement evidence. This remains an online observation.
      try {
        pendingLegacyRows(observed.view, target, true)
        stoppedQueuePreview.requiresHold++
      } catch (heldError) {
        if (!(heldError instanceof ServiceError)) throw heldError
        stoppedQueuePreview.stillUnresolved++
      }
    }
  }
  for (const row of current.sessions) {
    if (initialKeys.has(keyOf(row))) continue
    const target = { ai: row.ai, id: row.id }
    block(target, 'directory-changed')
    if (row.status === 'busy' || localRunning.has(keyOf(row))) block(target, 'running')
  }
  for (const [key, target] of localRunning) {
    if (!initialKeys.has(key) && !currentRows.has(key)) block(target, 'running')
  }
  // A batch must include every parent in its selected scope.
  let changed = true
  while (changed) {
    changed = false
    for (const { ai, id, parent } of initial.sessions) {
      const target = { ai, id }
      if (blocked.has(keyOf(target)) || !parent || (initialKeys.has(keyOf(parent)) && !blocked.has(keyOf(parent)))) continue
      block(target, 'parent-blocked')
      changed = true
    }
  }
  const directoryOrderChanged = !isDeepStrictEqual(initial.sessions.map(keyOf), current.sessions.map(keyOf))
  const foldersChanged = !isDeepStrictEqual(initial.folders, current.folders)
  const sharedRuntimeActive = !!(shared?.running.size || sharedUnassignedRuntimes.length)
  const scopeWithinBatchLimit = targets.length > 0 && targets.length <= legacyDeliverySessionLimit
  return {
    node, observed: initial.sessions.length, current: current.sessions.length,
    archived: initial.sessions.filter(row => row.archived).length,
    webFolders: initial.folders.filter(row => !row.source).length,
    directoryOrderChanged, foldersChanged, unassignedRuntimes, sharedUnassignedRuntimes, sharedRuntimeActive,
    archivePaginationRetries,
    scopeWithinBatchLimit,
    fullDirectoryPreflightClear: scopeWithinBatchLimit && !blocked.size && !directoryOrderChanged && !foldersChanged &&
      !archivePaginationRetries && !unassignedRuntimes.length && !sharedRuntimeActive,
    queued, receipts, stoppedQueuePreview,
    ready: targets.filter(target => !blocked.has(keyOf(target))), blocked: [...blocked.values()],
  }
}
