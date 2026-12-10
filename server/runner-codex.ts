import type { RuntimeModels } from '../src/domain.ts'
import type { GoalAction } from '../src/goal.ts'
import { effortLevels } from '../src/runtime-efforts.ts'
import { storedCodexGoal } from './codex-goal.ts'
import { ServiceError } from './service-error.ts'
import { runCodexSide, type SideAnswer, type SidePrompt } from './side-questions.ts'
import type { LocalSupplier } from '../src/supplier-settings.ts'

/** Codex 侧线程只需要运行目录与模型目录，配置对象仍归 NativeRunner 所有。 */
export interface CodexProfile {
  executable: string
  home: string
  env: NodeJS.ProcessEnv
  catalog: RuntimeModels
  legacyResource?: string
  local?: LocalSupplier
}

export interface CodexResolvedSupplier {
  env?: NodeJS.ProcessEnv
  args?: string[]
  wireModel?: string
}

/** Codex 目标与旁问的宿主能力：配置解析、停用判断和供应解析由内核提供。 */
export interface CodexRunnerHost {
  profile(supplier?: string): CodexProfile | undefined
  unavailable(supplier?: string): boolean
  resolve(profile: CodexProfile, model: string | undefined, signal: AbortSignal): Promise<CodexResolvedSupplier | undefined>
  cwd(cwd?: string): string
}

const validThread = (id: string) => /^[a-z0-9][\w-]{1,99}$/i.test(id)

export async function codexGoal(host: CodexRunnerHost, thread: { nativeId: string; supplier?: string },
  action: GoalAction | undefined, signal: AbortSignal) {
  const profile = host.profile(thread.supplier)
  if (!profile || !validThread(thread.nativeId)) throw new ServiceError(409, 'Codex 目标线程或供应不可用')
  const resolved = await host.resolve(profile, profile.catalog.defaultModel, signal)
  return storedCodexGoal(profile.executable, profile.home, { ...profile.env, ...resolved?.env }, thread.nativeId, action, signal,
    resolved?.args)
}

export async function runCodexSideTurn(host: CodexRunnerHost, thread: { nativeId: string; supplier?: string },
  cwd: string | undefined, model: string | undefined, effort: string | undefined,
  next: () => Promise<SidePrompt | undefined>, report: (answer: SideAnswer) => void, signal: AbortSignal) {
  const profile = host.profile(thread.supplier)
  if (!profile || host.unavailable(thread.supplier) || !validThread(thread.nativeId)) {
    throw new ServiceError(409, 'Codex 旁问线程或供应不可用')
  }
  const selected = model && profile.catalog.models.includes(model) ? model : profile.catalog.defaultModel
  const resolved = await host.resolve(profile, selected, signal)
  await runCodexSide({ executable: profile.executable, cwd: host.cwd(cwd), nativeId: thread.nativeId,
    env: { ...profile.env, ...resolved?.env }, args: resolved?.args ?? [], model: resolved?.wireModel ?? selected,
    effort: effort && effortLevels(profile.catalog, selected).includes(effort) ? effort : undefined }, next, report, signal)
}
