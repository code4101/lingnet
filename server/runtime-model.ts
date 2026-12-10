import type { ModelEfforts, RuntimeModels } from '../src/domain.ts'

export const validModelId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value)

export const validEffort = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)

export function configuredModels(defaultModel?: string, list?: string, effortList?: string, byModel?: string): RuntimeModels {
  const models = [...new Set([defaultModel ?? '', ...(list ?? '').split(',')].map(value => value.trim()).filter(Boolean))]
  if (models.length > 100 || models.some(model => !validModelId(model))) throw new Error('运行器模型配置无效')
  const efforts = [...new Set((effortList ?? '').split(',').map(value => value.trim()).filter(Boolean))]
  if (efforts.length > 20 || !efforts.every(validEffort)) throw new Error('运行器思考强度配置无效')
  const modelEfforts = new Map<string, ModelEfforts>()
  if (byModel !== undefined && byModel !== '') {
    let parsed: unknown
    try { parsed = JSON.parse(byModel) } catch { throw new Error('运行器模型强度配置必须是 JSON 对象') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('运行器模型强度配置必须是 JSON 对象')
    for (const [model, levels] of Object.entries(parsed)) {
      if (!models.includes(model) || !Array.isArray(levels) || levels.length > 20 || !levels.every(validEffort)) {
        throw new Error('运行器模型强度配置含未知模型或无效强度')
      }
      modelEfforts.set(model, { efforts: [...new Set<string>(levels)] })
    }
  }
  return { models, defaultModel: defaultModel?.trim() || undefined, ...(efforts.length ? { efforts } : {}),
    ...(modelEfforts.size ? { modelEfforts: Object.fromEntries(modelEfforts) } : {}) }
}

export const modelUnavailable = /model unavailable|model(?:\s+[^\n]{0,120})?\s+(?:not found|does not exist|not supported|is not available)|(?:unknown|unsupported|invalid) model|model_not_found|没有这个模型/i
export const effortUnavailable = /model unavailable: reasoning effort|invalid (?:value [^\n]{0,80} for )?(?:reasoning )?effort/i
export const quotaUnavailable = /quota|credit balance|billing|usage limit|insufficient_quota/i
export const quotaExhausted = /insufficient[_ ](?:quota|credits?|balance|funds)|credit balance.*(?:low|insufficient)|hit (?:your |the )?usage limit|usage limit (?:reached|exceeded)|payment required|(?:quota|usage limit|credits?).*(?:exhausted|exceeded|depleted)|(?:余额|额度).*(?:不足|耗尽|用完)|billing_hard_limit_reached/i
export const combinationSupplier = '@combination'
