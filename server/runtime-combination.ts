import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { harnesses, type Harness, type RuntimeModels } from '../src/domain.ts'
import { validModelId } from './runtime-model.ts'
import type { CombinationPolicy } from '../src/combination-settings.ts'
export type { CombinationPolicy } from '../src/combination-settings.ts'

export const runtimeLabels = { codex: 'CODEX', 'claude-code': 'CLAUDE', dsh: 'DSH' } as const
export const combinationFileLimit = 4 * 1024 * 1024
const format = 'lingnet.combination.v1'
export const sharedCombosHarnesses = ['api', 'opencode'] as const
export type SharedCombosHarness = typeof sharedCombosHarnesses[number]
export type CombinationStage = {
  format: typeof format | 'lingnet2.combination.v1'
  sourceDigest: string
  policies: Partial<Record<Harness, CombinationPolicy>>
  unsupportedHarnesses: string[]
  sharedCombosHarnesses?: SharedCombosHarness[]
  emptyHarnesses: Harness[]
  blockedModels: { ai: Harness; model: string }[]
}

export function supplierDefinitions(raw: string | undefined) {
  const value: unknown = raw === undefined ? [] : JSON.parse(raw)
  if (!Array.isArray(value) || value.length > 20) throw new Error('供应配置必须为数组，最多 20 项')
  const ids = new Set<string>()
  return value.map(entry => {
    if (!entry || typeof entry.id !== 'string' || !/^[a-z][a-z0-9_:]{0,31}$/.test(entry.id) ||
      entry.id === 'default' || ids.has(entry.id) || typeof entry.label !== 'string' ||
      !entry.label.trim() || entry.label.length > 80) throw new Error('供应编号或名称无效')
    ids.add(entry.id)
    return { id: entry.id as string, label: entry.label.trim() as string }
  })
}

export function policyRoutes(value: unknown, label: string, catalogFor?: (id: string) => RuntimeModels | undefined) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 组合供应须按模型配置`)
  const entries = Object.entries(value)
  if (entries.length > 2100) throw new Error(`${label} 组合供应模型过多`)
  return new Map(entries.map(([model, ids]) => {
    if (!validModelId(model) || !Array.isArray(ids) || !ids.length || ids.length > 21 ||
      new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(id) &&
        (!catalogFor || catalogFor(id)?.models.includes(model)))) throw new Error(`${label} 组合供应含无效模型或供应`)
    return [model, ids as string[]]
  }))
}

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const combinationRevision = (policy: CombinationPolicy) => sha(policy)
const fields = (value: object, expected: readonly string[]) =>
  Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))

export function validateCombinationPolicy(value: unknown, ai: Harness, catalogFor?: (id: string) => RuntimeModels | undefined) {
  if (!value || typeof value !== 'object' || !fields(value, ['model', 'routes'])) throw new Error('组合配置无效')
  const { model, routes } = value as CombinationPolicy
  const entries = policyRoutes(routes, runtimeLabels[ai], catalogFor)
  if (typeof model !== 'string' || (model && !entries.has(model))) throw new Error('组合默认模型不在路由中')
  return { model, routes: Object.fromEntries(entries) }
}

export function sealCombinationStage(stage: Omit<CombinationStage, 'format'>) {
  const payload: CombinationStage = { format, ...stage }
  return { payload, checksum: sha(payload) }
}

export function readCombinationStage(path: string): CombinationStage {
  const info = lstatSync(path)
  if (!info.isFile() || info.size > combinationFileLimit) throw new Error('组合候选须为普通 JSON 文件')
  let wrapped
  try { wrapped = JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw new Error('组合候选 JSON 无效') }
  const value = wrapped?.payload
  const keys = ['format', 'sourceDigest', 'policies', 'unsupportedHarnesses', 'emptyHarnesses', 'blockedModels']
  if (value && Object.hasOwn(value, 'sharedCombosHarnesses')) keys.push('sharedCombosHarnesses')
  if (!value || !fields(wrapped, ['payload', 'checksum']) ||
    !fields(value, keys) ||
    (value.format !== format && value.format !== 'lingnet2.combination.v1') || wrapped.checksum !== sha(value) ||
    typeof value.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceDigest) ||
    !value.policies || typeof value.policies !== 'object' ||
    Array.isArray(value.policies) || !Array.isArray(value.unsupportedHarnesses) || !Array.isArray(value.emptyHarnesses) ||
    !Array.isArray(value.blockedModels)) {
    throw new Error('组合候选格式或校验值不符')
  }
  const shared = value.sharedCombosHarnesses
  if (shared !== undefined && (!Array.isArray(shared) || new Set(shared).size !== shared.length ||
    shared.some(id => !sharedCombosHarnesses.includes(id) || value.unsupportedHarnesses.includes(id)))) {
    throw new Error('组合候选的宿主搭配列无效')
  }
  for (const [name, policy] of Object.entries(value.policies) as [Harness, CombinationPolicy][]) {
    if (!harnesses.includes(name) || !policy || !fields(policy, ['model', 'routes']) || typeof policy.model !== 'string') {
      throw new Error('组合候选运行器无效')
    }
    const routes = policyRoutes(policy.routes, runtimeLabels[name])
    if (!routes.size || (policy.model && !routes.has(policy.model))) throw new Error('组合候选默认模型不在路由中')
  }
  if (!value.unsupportedHarnesses.every((id: unknown) => typeof id === 'string' && /^[\w-]{1,60}$/.test(id)) ||
    !value.emptyHarnesses.every((ai: Harness) => harnesses.includes(ai)) ||
    !value.blockedModels.every((row: { ai: Harness; model: string }) =>
      row && fields(row, ['ai', 'model']) && harnesses.includes(row.ai) && validModelId(row.model))) {
    throw new Error('组合候选差异记录无效')
  }
  return value
}
