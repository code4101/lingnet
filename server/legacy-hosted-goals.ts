import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { goalStatuses, type GoalStatus, type ThreadGoal } from '../src/goal.ts'
import { keyOf, type SessionRef } from '../src/domain.ts'
import { LegacyReader } from './legacy-reader.ts'
import { readLegacyCodexThreads } from './legacy-codex-evidence.ts'
import { isolatedEvidenceHome } from './legacy-native-evidence.ts'
import { legacySnapshotCommand } from './legacy-snapshot-command.ts'
import { taskExportRows } from './legacy-peer-task-stream.ts'
import { stageStoppedNativeThreads, type HostedThreadBinding } from './legacy-hosted-threads.ts'
import { readCombinationStage } from './runtime-combination.ts'
import { combinationSupplier, validModelId } from './runtime-model.ts'

export interface HostedGoalBinding {
  target: SessionRef
  supplier: string | null
  home: string
  goal: ThreadGoal
  cadenceMs: number
  historicalModel?: string
  thread?: HostedThreadBinding
}

export interface HostedGoalProof {
  node: string
  copyId: string
  bindings: HostedGoalBinding[]
  triggers: Record<string, unknown>[]
}

type GoalTransfer = (node: string, copyId: string, ids: readonly string[], home?: string) => Promise<Map<string, string>>

export function legacyGoalTransfer(python: string, dataDir: string): GoalTransfer {
  const run = legacySnapshotCommand(python, dataDir, 'transfer-migration-goals', '旧版 Codex 目标接管')
  return (node, copyId, ids, home) => run({ node, copyId, sessions: ids, home }, async stream => {
    let bindings: Map<string, string> | undefined
    for await (const line of taskExportRows(stream, '旧版 Codex 目标接管')) {
      const report = record(line)
      const values = record(report.bindings)
      if (bindings || report.format !== 'lingnet-codex-goal-transfer-v1' || report.node !== node || report.copyId !== copyId ||
          Object.keys(values).length !== ids.length || ids.some(id => !Object.hasOwn(values, id) ||
            typeof values[id] !== 'string' || !/^[\w.-]{1,160}$/.test(values[id]))) {
        throw new Error('旧版 Codex 目标接管会话映射无效')
      }
      bindings = new Map(ids.map(id => [id, values[id] as string]))
    }
    if (!bindings) throw new Error('旧版 Codex 目标接管未返回结果')
    if (new Set(bindings.values()).size !== bindings.size) throw new Error('旧版 Codex 目标接管线程不唯一')
    return bindings
  })
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('旧版目标快照内容无效')
  return value as Record<string, unknown>
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function legacyGoal(value: unknown) {
  const row = record(value)
  const cadence = row.cadence_seconds === undefined ? 0 : row.cadence_seconds
  if (typeof cadence !== 'number' || !Number.isFinite(cadence) || cadence < 0 ||
      !Number.isSafeInteger(Math.ceil(cadence * 1000)) || cadence * 1000 > 1e12) {
    throw new Error('旧版目标续跑间隔无效')
  }
  const cadenceMs = Math.ceil(cadence * 1000)
  if (row.goal === null) return { cadenceMs, expected: null }
  const route = row.native_route === undefined ? undefined : record(row.native_route)
  const historicalModel = route?.provider === 'lingnet_combo' && validModelId(route.model) ? route.model : undefined
  const goal = record(row.goal)
  const status = goal.status === 'budget_limited' ? 'budgetLimited' : goal.status === 'usage_limited' ? 'usageLimited' : goal.status
  if (typeof status !== 'string' || !goalStatuses.includes(status as GoalStatus) || typeof goal.objective !== 'string' ||
      !goal.objective.trim() || (goal.token_budget !== null && !integer(goal.token_budget)) ||
      !integer(goal.tokens_used) || !integer(goal.time_used_seconds) || !integer(goal.updated_at_ms)) {
    throw new Error('旧版目标的状态或进度无效')
  }
  return { cadenceMs, historicalModel, expected: { objective: goal.objective, status, tokenBudget: goal.token_budget,
    tokensUsed: goal.tokens_used, timeUsedSeconds: goal.time_used_seconds, updatedAt: Math.floor(goal.updated_at_ms / 1000) } }
}

function capturedTriggers(value: unknown, targets: readonly SessionRef[]) {
  if (!Array.isArray(value) || value.length > 4096) throw new Error('旧版会话触发规则范围无效')
  const scope = new Set(targets.map(keyOf))
  const names = new Set<string>()
  return value.map(record).map(rule => {
    const { ai, session_id: id, name, enabled, next_time: next, schedule, revision, observer } = rule
    if (typeof ai !== 'string' || typeof id !== 'string' || !scope.has(ai + '/' + id) ||
        typeof name !== 'string' || !name.trim() || names.has(name) || typeof enabled !== 'boolean' ||
        (next !== null && (typeof next !== 'number' || !Number.isFinite(next) || next < 0)) ||
        !['idle', 'interval', 'cron', 'once', 'event'].includes(String(record(schedule).kind)) ||
        !integer(revision) || typeof observer !== 'string') throw new Error('旧版会话触发规则缺少有效配置或绑定')
    names.add(name)
    return rule
  }).sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

export function historicalGoalSupplier(model: string | undefined, routes: Readonly<Record<string, readonly string[]>> | undefined,
  settings: NodeJS.ProcessEnv): string | undefined {
  if (!model || !routes || !Object.hasOwn(routes, model)) return
  // The historical alias was used only for custom providers. Absent a unique authorized route,
  // the saved model and alias cannot distinguish two providers that offered the same model.
  const custom = routes[model]!.filter(id => id !== 'default')
  const [supplier] = custom
  if (custom.length === 1 && supplier &&
      settings[`LINGNET_CODEX_SUPPLIER_${supplier.toUpperCase()}_LEGACY_RESOURCE`]) return supplier
}

/** Compare the source mirror and an isolated writable Codex home without loading or starting threads. */
export async function proveHostedGoals(source: string, destination: string, origin: string, token: string, node: string, copyId: string,
  targets: readonly SessionRef[], supplierFor: (target: SessionRef) => string | null | undefined,
  settings: NodeJS.ProcessEnv, transfer?: GoalTransfer): Promise<HostedGoalProof> {
  const mirror = new LegacyReader(origin, token)
  try {
    await mirror.requireMigrationMirror(node, copyId)
    const triggers = capturedTriggers(await mirror.migrationTriggers(), targets)
    const selected = targets.filter(row => row.ai === 'codex')
    const groups = new Map<string | null, { target: SessionRef; source: ReturnType<typeof legacyGoal>; historicalModel?: string }[]>()
    const combinationFile = settings.LINGNET_COMBINATION_FILE
    const routes = combinationFile ? readCombinationStage(combinationFile).policies.codex?.routes : undefined
    for (let offset = 0; offset < selected.length; offset += 8) {
      const batch = selected.slice(offset, offset + 8)
      const values = await Promise.all(batch.map(async target => ({ target, source: legacyGoal(await mirror.migrationGoal(target)) })))
      for (const entry of values) {
        if (!entry.source.expected) continue
        const configured = supplierFor(entry.target)
        const historicalModel = configured === undefined ? entry.source.historicalModel : undefined
        const supplier = configured === undefined ? historicalGoalSupplier(historicalModel, routes, settings) : configured
        if (supplier === undefined || supplier === combinationSupplier) throw new Error('旧版目标缺少实际供应映射：' + keyOf(entry.target))
        if (!groups.has(supplier)) groups.set(supplier, [])
        groups.get(supplier)!.push({ ...entry, historicalModel })
      }
    }
    const bindings: HostedGoalBinding[] = []
    const claimed = new Set<string>()
    const goalSessions = [...groups.values()].flat().map(({ target }) => target.id)
    const nativeIds = transfer && goalSessions.length ? await transfer(node, copyId, goalSessions) : undefined
    for (const [supplier, rows] of groups) {
      const label = supplier ? 'CODEX_SUPPLIER_' + supplier.toUpperCase() : 'CODEX'
      const configured = settings[`LINGNET_${label}_HOME`]
      if (!configured) throw new Error('旧版目标缺少已配置的 Codex 目录')
      const home = await isolatedEvidenceHome(configured, source, destination)
      const originals = [join(homedir(), '.codex'), process.env.CODEX_HOME, settings.CODEX_HOME]
      for (const path of originals) {
        if (path && !relative(await realpath(path).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          return path
        }), home)) throw new Error('目标接管核验必须使用独立 Codex 目录')
      }
      const env = { ...settings, LINGNET_CODEX_HOME: home }
      const transcripts = new Map<string, HostedThreadBinding>()
      if (transfer && nativeIds) {
        const original = join(await realpath(source), 'runner-home', '.codex')
        const threads = rows.map(({ target }) => ({
          row: { target: { ai: 'codex' as const, id: nativeIds.get(target.id)! }, supplier }, source: original, home,
        }))
        const copied = await stageStoppedNativeThreads(threads, AbortSignal.timeout(120_000))
        for (const { nativeId, records } of copied) {
          const files = records.map(({ path, sha256 }) => ({ rollout: path, sha256 }))
          const head = files.pop()!
          transcripts.set(nativeId, { target: { ai: 'codex', id: nativeId }, home, supplier, ...head,
            ...(files.length ? { predecessors: files } : {}) })
        }
        // Let Codex initialize its own storage schema even when this is a new supplier profile.
        await readLegacyCodexThreads(source, destination, env, async (_, readGoal) => readGoal(threads[0]!.row.target.id), true)
        const restored = await transfer(node, copyId, rows.map(({ target }) => target.id), home)
        if (rows.some(({ target }) => restored.get(target.id) !== nativeIds.get(target.id))) {
          throw new Error('Codex 目标所属线程在接管期间变化')
        }
      }
      await readLegacyCodexThreads(source, destination, env, async (thread, nativeGoal) => {
        for (const { target, source: expected, historicalModel } of rows) {
          const nativeId = nativeIds?.get(target.id) ?? target.id
          const native = await nativeGoal(nativeId)
          const identity = JSON.stringify([home, nativeId])
          if (!native || (await thread(nativeId, false)).id !== nativeId || claimed.has(identity)) {
            throw new Error('缺少目标所属的唯一原生线程：' + keyOf(target))
          }
          const { createdAt: _, threadId: __, ...actual } = native
          if (!isDeepStrictEqual(actual, expected.expected)) throw new Error('Codex 目标快照与一代状态不一致：' + keyOf(target))
          claimed.add(identity)
          const transcript = transcripts.get(nativeId)
          bindings.push({ target, supplier, home, goal: native, cadenceMs: expected.cadenceMs,
            ...(historicalModel ? { historicalModel } : {}),
            ...(transcript ? { thread: transcript } : {}) })
        }
      }, true)
    }
    if (!isDeepStrictEqual(triggers, capturedTriggers(await mirror.migrationTriggers(), targets))) {
      throw new Error('旧版会话触发规则在验封期间变化')
    }
    await mirror.requireMigrationMirror(node, copyId)
    return { node, copyId, bindings, triggers }
  } finally { mirror.close() }
}
