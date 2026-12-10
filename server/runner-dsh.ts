import type { ModelEfforts, RuntimeModels } from '../src/domain.ts'
import { effortLevels, modelEfforts } from '../src/runtime-efforts.ts'
import { discoverDsh, runDsh } from './dsh-acp.ts'

/** dsh 模型目录的读写口；目录归 RunnerConfig 所有，限制逻辑仍由宿主提供。 */
export interface DshCatalogHost {
  declared: RuntimeModels
  catalog(): RuntimeModels
  limit(model: string, reported: ModelEfforts): ModelEfforts
  replaced(catalog: RuntimeModels): void
  changed?(): void
}

export interface DshDiscoveryHost extends DshCatalogHost {
  executable: string
  cwd: string
  env: NodeJS.ProcessEnv
}

/** ACP 模型发现只认识自己声明的模型，结果按宿主限制合并进目录。 */
export async function discoverDshCatalog(host: DshDiscoveryHost, signal: AbortSignal): Promise<void> {
  const capabilities = new Map<string, ModelEfforts>()
  await discoverDsh(host.executable, host.cwd, host.env, host.declared.models.slice(0, 12), signal,
    (model, capability) => capabilities.set(model, capability))
  const previous = host.catalog().modelEfforts ?? {}
  const next = { ...previous }
  for (const [model, capability] of capabilities) next[model] = host.limit(model, capability)
  if (JSON.stringify(previous) === JSON.stringify(next)) return
  host.replaced({ ...host.catalog(), modelEfforts: next })
  host.changed?.()
}

/** 运行时观察到的档位覆盖目录，首次回答沿用发现阶段的默认档位。 */
export function observeDshModel(host: DshCatalogHost, model: string, reported: ModelEfforts, fresh: boolean): void {
  if (!host.declared.models.includes(model)) return
  const catalog = host.catalog()
  const previous = modelEfforts(catalog, model)
  const observed = host.limit(model, { ...reported, defaultEffort: fresh ? reported.defaultEffort : previous?.defaultEffort })
  if (JSON.stringify(previous) === JSON.stringify(observed)) return
  host.replaced({ ...catalog, modelEfforts: { ...catalog.modelEfforts, [model]: observed } })
  host.changed?.()
}

/** dsh 在发现前允许候选中档位，发现后只看 ACP 实际广告的能力。 */
export function dshEffortRules(declared: RuntimeModels, catalog: RuntimeModels, selected?: string | null) {
  const declaredEfforts = modelEfforts(declared, selected)?.efforts ?? declared.efforts
  return {
    allowed: declaredEfforts ? declaredEfforts : effortLevels(catalog, selected),
    waitForAcp: !declaredEfforts && !modelEfforts(catalog, selected),
  }
}

export interface DshTurn {
  executable: string
  cwd: string
  env: NodeJS.ProcessEnv
  input: Parameters<typeof runDsh>[3]
  model?: string
  policy: { legacyFullAccess?: boolean; externalSupplier?: boolean; provider?: string }
  observe(model: string, capability: ModelEfforts): void
  displayModel(model: string): string
}

/** 一条 dsh 回合；线上模型名与宿主展示名在此互换，调用方拿到的都是展示名。 */
export async function runDshTurn(turn: DshTurn) {
  const answer = await runDsh(turn.executable, turn.cwd, turn.env, turn.input, turn.model,
    (model, capability) => turn.observe(turn.displayModel(model), capability), turn.policy)
  return { ...answer, model: turn.displayModel(answer.model) }
}
