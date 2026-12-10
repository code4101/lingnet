import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { harnesses, type Harness, type RuntimeModels, type SessionRef } from '../src/domain.ts'
import { LegacyReader } from './legacy-reader.ts'
import { combinationFileLimit, policyRoutes, readCombinationStage, runtimeLabels, sealCombinationStage, sharedCombosHarnesses,
  supplierDefinitions, type CombinationPolicy, type CombinationStage, type SharedCombosHarness } from './runtime-combination.ts'
import { combinationSupplier, configuredModels, validModelId } from './runtime-model.ts'

export type LegacySessionSupplier = { supplier: string | null; model?: string; active?: string | null; pending?: string | null }

function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('旧组合配置格式无效')
  return raw as Record<string, unknown>
}

function profile(raw: unknown) {
  const envelope = record(raw)
  const value = record(envelope.profile)
  const settings = record(value.settings)
  if (value.format !== 'lingnet.ai-profile' || value.schema_version !== 1 ||
    typeof envelope.current_digest !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.current_digest) ||
    !Array.isArray(value.supply_order) || !value.supply_order.every(item => typeof item === 'string') ||
    new Set(value.supply_order).size !== value.supply_order.length) throw new Error('旧组合配置版本或供应顺序无效')
  const referenced = new Set<string>()
  const cells = new Map<string, Set<string>>()
  for (const [model, route] of Object.entries(record(settings.routes))) {
    const active = new Set<string>()
    for (const [ai, channels] of Object.entries(record(record(route).cells ?? {}))) {
      if (!Array.isArray(channels) || !channels.every(channel => typeof channel === 'string') ||
        !/^[\w-]{1,60}$/.test(ai)) throw new Error('旧组合路由格式无效')
      if (channels.length) { referenced.add(ai); active.add(ai) }
    }
    cells.set(model, active)
  }
  const expected: Partial<Record<Harness, string[]>> = {}
  const disabled = new Set<string>()
  for (const [family, policy] of Object.entries(record(settings.family_models ?? {}))) {
    const entry = record(policy)
    const enabled = entry.enabled
    if (enabled === undefined) continue
    if (!Array.isArray(enabled) || !enabled.every(model => typeof model === 'string')) throw new Error('旧组合启用模型清单无效')
    for (const list of [entry.seen, entry.order, entry.hidden]) {
      if (Array.isArray(list)) for (const model of list) {
        if (typeof model === 'string' && !enabled.includes(model)) disabled.add(model)
      }
    }
    for (const model of enabled as string[]) {
      for (const ai of harnesses) {
        if (cells.get(model)?.has(ai) || cells.get('@' + family)?.has(ai)) (expected[ai] ??= []).push(model)
      }
    }
  }
  return { digest: envelope.current_digest, order: value.supply_order as string[], referenced: [...referenced].sort(),
    expected, disabled: [...disabled].sort() }
}

export async function readLegacySupplierMapping(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > 256 * 1024) throw new Error('供应映射须为普通 JSON 文件')
  let raw: unknown
  try { raw = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) }
  catch { throw new Error('供应映射 JSON 无效') }
  const result = new Map<Harness, Map<string, string>>()
  for (const [ai, values] of Object.entries(record(raw)) as [Harness, unknown][]) {
    if (!harnesses.includes(ai)) throw new Error('供应映射含未支持的运行器')
    const map = new Map<string, string>()
    for (const [source, target] of Object.entries(record(values))) {
      if (!source || source.length > 160 || source !== source.trim() || /[\u0000-\u001f\u007f]/.test(source) ||
        typeof target !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(target)) {
        throw new Error('供应映射编号无效')
      }
      if ([...map.values()].includes(target)) throw new Error('多个旧供应不能映射到同一个新供应')
      map.set(source, target)
    }
    result.set(ai, map)
  }
  return result
}

export function legacySupplierMappingDigest(mapping: Awaited<ReturnType<typeof readLegacySupplierMapping>>) {
  const entries = harnesses.filter(ai => mapping.has(ai)).map(ai => [ai,
    [...mapping.get(ai)!].sort(([left], [right]) => left < right ? -1 : Number(left !== right))])
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}
function targetCatalogs(ai: Harness, env: NodeJS.ProcessEnv) {
  const label = runtimeLabels[ai]
  const root = 'LINGNET_' + label
  if (!isAbsolute(env[root + '_EXECUTABLE'] ?? '') || !isAbsolute(env[root + '_HOME'] ?? '')) {
    throw new Error(label + ' 缺少新运行器或授权目录配置')
  }
  const result = new Map<string, RuntimeModels>()
  for (const [id, prefix] of [['default', root], ...supplierDefinitions(env[root + '_SUPPLIERS'])
    .map(item => [item.id, root + '_SUPPLIER_' + item.id.toUpperCase()])] as [string, string][]) {
    if (!isAbsolute(env[prefix + '_HOME'] ?? '')) throw new Error(label + ' 缺少供应授权目录')
    result.set(id, configuredModels(env[prefix + '_MODEL'], env[prefix + '_MODELS']))
  }
  return result
}

function catalog(raw: unknown) {
  const result = record(raw)
  if (!Array.isArray(result.channels) || typeof result.default_model !== 'string') throw new Error('旧组合模型目录无效')
  const combination = result.channels.map(record).filter(row => row.combination === true && row.resource === '')
  if (combination.length !== 1 || !Array.isArray(combination[0]?.families)) throw new Error('旧组合模型目录缺少组合供应')
  const families = combination[0].families.map(record)
  if (families.some(row => !Array.isArray(row.models))) throw new Error('旧组合模型清单无效')
  const models = [...new Set(families.flatMap(row => row.models as unknown[]))]
  if (models.length > 2100 || !models.every(validModelId)) throw new Error('旧组合模型清单超限或含不支持的编号')
  return { models, defaultModel: result.default_model }
}

function candidates(raw: unknown, model: string, order: Set<string>) {
  const result = record(raw)
  if (result.model !== model || !Array.isArray(result.candidates)) throw new Error('旧组合候选与请求模型不符')
  const contents = result.candidates.map(record)
  const seen = new Set<string>()
  const compatible: string[] = []
  for (const candidate of contents) {
    const id = candidate.resource
    if (typeof id !== 'string' || seen.has(id) || !order.has(id) || typeof candidate.compatible !== 'boolean') {
      throw new Error('旧组合候选的供应身份或顺序无效')
    }
    seen.add(id)
    if (candidate.compatible) compatible.push(id)
  }
  return { compatible, total: contents.length }
}

export async function legacySessionSuppliers(reader: LegacyReader, mappingFile: string, policyFile: string,
  env = process.env) {
  const mapping = await readLegacySupplierMapping(mappingFile)
  const policy = readCombinationStage(policyFile)
  const snapshot = profile(await reader.combinationProfile())
  if (snapshot.digest !== policy.sourceDigest) throw new Error('旧组合配置已变化，请重新生成路由候选')
  const known = new Set(snapshot.order)
  const physical = (id: string) => id === 'default' ? null : id
  const catalogs = new Map<Harness, ReturnType<typeof targetCatalogs>>()
  return {
    sourceDigest: snapshot.digest,
    mappingDigest: legacySupplierMappingDigest(mapping),
    controlDefault: (ai: Harness) => policy.emptyHarnesses.includes(ai) ? undefined :
      policy.policies[ai] ? combinationSupplier : null,
    verify: async () => {
      if (JSON.stringify(profile(await reader.combinationProfile())) !== JSON.stringify(snapshot)) {
        throw new Error('旧组合配置在会话迁移期间变化')
      }
    },
    capture: async (target: SessionRef, explicitModel?: string, resource?: string): Promise<LegacySessionSupplier | undefined> => {
      const binding = mapping.get(target.ai)
      const mapped = (id: string) => {
        const supplier = binding?.get(id)
        if (!known.has(id) || !supplier) throw new Error('旧会话供应缺少有效映射')
        return supplier
      }
      if (resource) {
        let targetCatalog = catalogs.get(target.ai)
        if (!targetCatalog) { targetCatalog = targetCatalogs(target.ai, env); catalogs.set(target.ai, targetCatalog) }
        const supplier = mapped(resource)
        const catalog = targetCatalog.get(supplier)
        if (!catalog || (explicitModel && !catalog.models.includes(explicitModel))) throw new Error('旧会话的固定供应不支持原模型')
        return { supplier: physical(supplier) }
      }
      const config = policy.policies[target.ai]
      if (!config) {
        if (policy.emptyHarnesses.includes(target.ai)) throw new Error('旧会话的组合供应没有兼容模型')
        return
      }
      const model = explicitModel || config.model
      if (!model) return { supplier: combinationSupplier }
      if (!Object.hasOwn(config.routes, model)) throw new Error('旧会话选定模型没有可迁移的组合路由')
      const state = record(await reader.combinationCandidates(target.ai, model, target.id))
      const ids = candidates(state, model, known).compatible.map(mapped)
      if (JSON.stringify(ids) !== JSON.stringify(config.routes[model])) throw new Error('旧会话的组合候选与路由候选不一致')
      const resolveState = (id: unknown) => {
        if (typeof id !== 'string') throw new Error('旧会话组合供应状态无效')
        if (!id) return undefined
        const supplier = mapped(id)
        if (!ids.includes(supplier)) throw new Error('旧会话的实际或待切换供应已不可用')
        return physical(supplier)
      }
      return { supplier: combinationSupplier, model, active: resolveState(state.active), pending: resolveState(state.pending) }
    },
  }
}

async function observePolicy(reader: LegacyReader, snapshot: ReturnType<typeof profile>) {
  const source: Partial<Record<Harness, CombinationPolicy>> = {}
  const emptyHarnesses: Harness[] = []
  const blockedModels: CombinationStage['blockedModels'] = []
  const known = new Set(snapshot.order)
  for (const ai of harnesses.filter(ai => snapshot.referenced.includes(ai))) {
    const { models, defaultModel } = catalog(await reader.combinationCatalog(ai))
    if (models.some(model => snapshot.disabled.includes(model))) {
      throw new Error('旧组合模型目录仍含已停用模型，请重新生成')
    }
    const currentDefault = record(await reader.combinationCandidates(ai, '')).model
    if (defaultModel !== currentDefault) throw new Error('旧组合模型目录尚未同步到当前默认模型，请重新生成')
    for (const name of new Set(snapshot.expected[ai] ?? [])) {
      if (models.includes(name)) continue
      if (!validModelId(name)) throw new Error('旧组合启用模型编号不受支持')
      if (candidates(await reader.combinationCandidates(ai, name), name, known).total) {
        throw new Error('旧组合模型目录尚未同步到当前启用模型，请重新生成')
      }
    }
    const sourceRoutes: [string, string[]][] = []
    for (const model of models) {
      const { compatible: ids } = candidates(await reader.combinationCandidates(ai, model), model, known)
      if (ids.length) sourceRoutes.push([model, ids])
      else blockedModels.push({ ai, model })
    }
    if (defaultModel && !sourceRoutes.some(([model]) => model === defaultModel)) {
      throw new Error(runtimeLabels[ai] + ' 旧默认模型没有兼容供应，无法保留默认路由')
    }
    if (!sourceRoutes.length) { emptyHarnesses.push(ai); continue }
    source[ai] = { model: defaultModel, routes: Object.fromEntries(sourceRoutes) }
  }
  return { source, emptyHarnesses, blockedModels,
    sharedCombosHarnesses: snapshot.referenced.filter((ai): ai is SharedCombosHarness => sharedCombosHarnesses.some(id => id === ai)),
    unsupportedHarnesses: snapshot.referenced.filter(ai => !harnesses.includes(ai as Harness) && !sharedCombosHarnesses.some(id => id === ai)) }
}

function bindPolicy(source: Awaited<ReturnType<typeof observePolicy>>['source'], known: ReadonlySet<string>,
  mapping: Awaited<ReturnType<typeof readLegacySupplierMapping>>, env: NodeJS.ProcessEnv) {
  const policies: Partial<Record<Harness, CombinationPolicy>> = {}
  for (const [ai, policy] of Object.entries(source) as [Harness, CombinationPolicy][]) {
    const binding = mapping.get(ai)
    if (!binding) throw new Error(runtimeLabels[ai] + ' 缺少旧供应到新供应的映射')
    const target = targetCatalogs(ai, env)
    for (const [from, to] of binding) {
      if (!known.has(from) || !target.has(to)) throw new Error(runtimeLabels[ai] + ' 供应映射中有未知编号')
    }
    const mapped = Object.fromEntries(Object.entries(policy.routes).map(([model, ids]) => [model, ids.map(id => {
      const supplier = binding.get(id)
      if (!supplier) throw new Error(runtimeLabels[ai] + ' 有生效的旧供应未映射')
      if (!target.get(supplier)?.models.includes(model)) throw new Error(runtimeLabels[ai] + ' 新供应缺少旧路由要求的模型')
      return supplier
    })]))
    policyRoutes(mapped, runtimeLabels[ai], id => target.get(id))
    policies[ai] = { model: policy.model, routes: mapped }
  }
  return policies
}

export function combinationStageReport(payload: CombinationStage) {
  return { sourceDigest: payload.sourceDigest,
    models: Object.fromEntries(Object.entries(payload.policies).map(([ai, policy]) => [ai, Object.keys(policy.routes).length])),
    ...(payload.sharedCombosHarnesses === undefined ? {} : { sharedCombosHarnesses: payload.sharedCombosHarnesses }),
    unsupportedHarnesses: payload.unsupportedHarnesses, emptyHarnesses: payload.emptyHarnesses, blockedModels: payload.blockedModels }
}

async function inspectLegacyCombinations(origin: string, token: string) {
  const reader = new LegacyReader(origin, token)
  try {
    const initial = profile(await reader.combinationProfile())
    const data = await observePolicy(reader, initial)
    const check = await observePolicy(reader, initial)
    const last = profile(await reader.combinationProfile())
    if (JSON.stringify(initial) !== JSON.stringify(last) || JSON.stringify(data) !== JSON.stringify(check)) {
      throw new Error('旧组合配置或有效候选在读取期间变化，请重新生成')
    }
    return { initial, data }
  } finally { reader.close() }
}

export async function auditLegacyCombinations(origin: string, token: string) {
  const { initial, data } = await inspectLegacyCombinations(origin, token)
  return { sourceDigest: initial.digest, ...data }
}

export async function stageLegacyCombinations(origin: string, token: string, mappingFile: string, destination: string,
  env = process.env) {
  const mapping = await readLegacySupplierMapping(mappingFile)
  const { initial, data: { source, ...data } } = await inspectLegacyCombinations(origin, token)
  const policies = bindPolicy(source, new Set(initial.order), mapping, env)
  const sealed = sealCombinationStage({ sourceDigest: initial.digest, policies, ...data })
  const bytes = JSON.stringify(sealed) + '\n'
  if (Buffer.byteLength(bytes) > combinationFileLimit) throw new Error('组合候选超过容量限制')
  const output = resolve(destination)
  const temporary = join(dirname(output), '.lingnet-combination-' + randomUUID())
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true })
  try { await link(temporary, output) }
  finally { await unlink(temporary) }
  return combinationStageReport(sealed.payload)
}
