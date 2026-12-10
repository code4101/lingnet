import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Harness } from '../src/domain.ts'
import { harnesses } from '../src/domain.ts'
import { supplierFormat, supplierProviderLabel, type LocalSupplier, type LocalSupplierView,
  type SupplierDocument, type SupplierProvider, type SupplierSettings } from '../src/supplier-settings.ts'
import { validEffort, validModelId } from './runtime-model.ts'
import { ServiceError } from './service-error.ts'

const MAX_SUPPLIERS = 100
const MAX_FILE_BYTES = 1024 * 1024
const MAX_API_KEY = 4096
const ID = /^[a-z][a-z0-9_-]{0,31}$/
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const extraEnvironment = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'ANTHROPIC_CUSTOM_HEADERS'])
const providerChoices: Record<Harness, SupplierProvider[]> = {
  codex: ['account', 'openai', 'opencode-go'],
  'claude-code': ['anthropic', 'opencode-go'],
  dsh: ['deepseek', 'opencode-go'],
}
const nativeHomes = { codex: 'CODEX_HOME', 'claude-code': 'CLAUDE_CONFIG_DIR', dsh: 'DSH_HOME' } as const
const runtimeLabels = { codex: 'CODEX', 'claude-code': 'CLAUDE', dsh: 'DSH' } as const

const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max &&
  value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)

function providerUrl(value: unknown) {
  if (typeof value !== 'string' || !text(value, 4096) || !value) throw new ServiceError(422, '供应地址不能为空')
  let url: URL
  try { url = new URL(value) } catch { throw new ServiceError(422, '供应地址无效') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new ServiceError(422, '供应地址须为不含凭据的 HTTP(S) 地址')
  }
  return value
}

function apiKey(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > MAX_API_KEY || !/^[\x21-\x7e]+$/.test(value)) {
    throw new ServiceError(422, '供应密钥无效')
  }
  return value
}

function supplierId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value) || ['default', 'combination', 'import', 'export'].includes(value) ||
    value.startsWith('legacy_') || value.startsWith('builtin_') || value.startsWith('account_')) {
    throw new ServiceError(422, '供应编号须以小写字母开头，只能使用小写字母、数字、下划线和连字符')
  }
  return value
}

export function slugId(label: string, harness: Harness) {
  const base = label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  return (base || harness.replace(/-/g, '')) + '-' + randomUUID().slice(0, 6)
}

function modelList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new ServiceError(422, '请填写 1 到 100 个模型')
  const models = [...new Set(value.map(model => typeof model === 'string' ? model.trim() : model))]
  if (!models.every(validModelId)) throw new ServiceError(422, '模型名称无效')
  return models as string[]
}

function effortList(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (!Array.isArray(value) || value.length > 20 || !value.every(validEffort)) throw new ServiceError(422, '思考强度无效')
  return [...new Set(value)] as string[]
}

function wireModelMap(value: unknown, models: string[]): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceError(422, '模型映射无效')
  const entries = Object.entries(value)
  if (entries.length > models.length) throw new ServiceError(422, '模型映射无效')
  const result: Record<string, string> = {}
  for (const [model, wire] of entries) {
    if (!models.includes(model) || !validModelId(wire)) throw new ServiceError(422, '模型映射包含未知模型')
    if (wire !== model) result[model] = wire
  }
  return Object.keys(result).length ? result : undefined
}

function extraEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceError(422, '供应环境变量无效')
  const result: Record<string, string> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (!extraEnvironment.has(name) || !ENV_NAME.test(name) || typeof entry !== 'string' || entry.length > 4096 ||
      /[\u0000\r\n]/.test(entry)) throw new ServiceError(422, '供应环境变量无效')
    result[name] = entry
  }
  return Object.keys(result).length ? result : undefined
}

export function normalizeSupplier(input: unknown, existing?: LocalSupplier): LocalSupplier {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ServiceError(422, '供应配置无效')
  const row = input as Record<string, unknown>
  if (!harnesses.includes(row.harness as Harness)) throw new ServiceError(422, '请选择运行器')
  const harness = row.harness as Harness
  const label = typeof row.label === 'string' ? row.label.trim() : ''
  if (!label || label.length > 80 || !text(label, 80)) throw new ServiceError(422, '供应名称不能为空')
  const provider = row.provider as SupplierProvider
  if (!providerChoices[harness].includes(provider)) throw new ServiceError(422, `该运行器不支持${supplierProviderLabel[provider] ?? '此供应方式'}`)
  const id = row.id === undefined || row.id === '' ? slugId(label, harness) : supplierId(row.id)
  if (existing && existing.harness !== harness) throw new ServiceError(422, '不能修改已有供应的运行器')
  const models = modelList(row.models)
  const defaultModel = typeof row.defaultModel === 'string' && row.defaultModel.trim() ? row.defaultModel.trim() : models[0]!
  if (!models.includes(defaultModel)) throw new ServiceError(422, '默认模型必须在模型列表中')
  const supplier: LocalSupplier = { id, label, harness, provider, models, defaultModel }
  const efforts = effortList(row.efforts)
  if (efforts) supplier.efforts = efforts
  const wireModels = wireModelMap(row.wireModels, models)
  if (wireModels) supplier.wireModels = wireModels
  const env = extraEnv(row.env)
  if (env) supplier.env = env
  if (provider === 'account') {
    if (harness !== 'codex') throw new ServiceError(422, '只有 Codex 可以使用账号登录')
    if (row.baseUrl || row.apiKey) throw new ServiceError(422, '账号登录不需要地址或密钥')
    return supplier
  }
  supplier.baseUrl = providerUrl(row.baseUrl)
  const candidate = typeof row.apiKey === 'string' ? row.apiKey : ''
  if (candidate) supplier.apiKey = apiKey(candidate)
  else if (existing?.apiKey && existing.harness === harness) supplier.apiKey = existing.apiKey
  else throw new ServiceError(422, '请填写供应密钥')
  return supplier
}

function publicSupplier(supplier: LocalSupplier): LocalSupplierView {
  const { apiKey: key, ...view } = supplier
  return { ...view, models: [...view.models], hasCredential: !!key }
}

function parseDocument(value: unknown): { suppliers: unknown[]; replace?: boolean } {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > MAX_FILE_BYTES) throw new ServiceError(413, '供应文件过大')
    try { value = JSON.parse(value) } catch { throw new ServiceError(400, '供应文件不是有效的 JSON') }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceError(400, '供应文件格式无效')
  const row = value as Record<string, unknown>
  if (row.format !== supplierFormat || !Array.isArray(row.suppliers)) throw new ServiceError(400, '供应文件格式不受支持')
  if (row.suppliers.length > MAX_SUPPLIERS) throw new ServiceError(413, '供应数量超出上限')
  return { suppliers: row.suppliers, replace: row.replace === true }
}

/** 每台设备自己的供应目录；不参与 CodeYun 或其他设备的同步。 */
export class SupplierStore {
  readonly file: string
  readonly directory: string
  constructor(root: string) {
    this.directory = join(root, 'suppliers')
    this.file = join(root, 'suppliers.json')
  }

  /** 供应子进程使用的独立登录目录。 */
  home(harness: Harness, id: string) {
    return join(this.directory, runtimeLabels[harness].toLowerCase(), id)
  }

  read(): { suppliers: LocalSupplier[]; error?: string } {
    if (!existsSync(this.file)) return { suppliers: [] }
    try {
      if (statSync(this.file).size > MAX_FILE_BYTES) return { suppliers: [], error: '供应配置超过大小上限' }
      const value: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
      const row = value as Record<string, unknown>
      if (row.format !== supplierFormat || !Array.isArray(row.suppliers) || row.suppliers.length > MAX_SUPPLIERS) {
        throw new Error('unsupported format')
      }
      const result: LocalSupplier[] = []
      const seen = new Set<string>()
      for (const entry of row.suppliers) {
        const supplier = normalizeSupplier(entry)
        if (seen.has(supplier.id)) throw new Error('duplicate supplier id')
        seen.add(supplier.id)
        result.push(supplier)
      }
      return { suppliers: result }
    } catch {
      return { suppliers: [], error: '本机供应配置无法读取，请从导出文件重新导入或直接编辑 suppliers.json' }
    }
  }

  settings(): SupplierSettings {
    const { suppliers, error } = this.read()
    return { format: supplierFormat, suppliers: suppliers.map(publicSupplier), ...(error ? { error } : {}) }
  }

  upsert(value: unknown) {
    const current = this.read()
    if (current.error) throw new ServiceError(409, current.error)
    const row = value as Record<string, unknown> | null
    const requested = typeof row?.id === 'string' && row.id ? row.id : undefined
    const existing = requested ? current.suppliers.find(supplier => supplier.id === requested) : undefined
    const supplier = normalizeSupplier(value, existing)
    if (!existing && (current.suppliers.some(item => item.id === supplier.id) || current.suppliers.length >= MAX_SUPPLIERS)) {
      throw new ServiceError(409, '供应编号已存在或数量已达上限')
    }
    const suppliers = existing
      ? current.suppliers.map(item => item.id === supplier.id ? supplier : item)
      : [...current.suppliers, supplier]
    this.write(suppliers)
    return publicSupplier(supplier)
  }

  remove(id: string) {
    const current = this.read()
    if (current.error) throw new ServiceError(409, current.error)
    supplierId(id)
    const suppliers = current.suppliers.filter(supplier => supplier.id !== id)
    if (suppliers.length === current.suppliers.length) throw new ServiceError(404, '供应不存在')
    this.write(suppliers)
  }

  import(value: unknown, replace = false) {
    const parsed = parseDocument(value)
    const current = this.read()
    // 本机文件损坏时，导入是恢复路径；只有非替换导入才需要保留现有条目。
    const byId = new Map(current.error ? [] : current.suppliers.map(supplier => [supplier.id, supplier]))
    if (replace || parsed.replace) byId.clear()
    for (const entry of parsed.suppliers) {
      const requested = (entry as { id?: unknown } | null)?.id
      const existing = typeof requested === 'string' ? byId.get(requested) : undefined
      const supplier = normalizeSupplier(entry, existing)
      if (!existing && byId.size >= MAX_SUPPLIERS) throw new ServiceError(413, '供应数量超出上限')
      byId.set(supplier.id, supplier)
    }
    this.write([...byId.values()])
    return this.settings()
  }

  export(includeSecrets = false): SupplierDocument {
    const current = this.read()
    if (current.error) throw new ServiceError(409, current.error)
    return {
      format: supplierFormat,
      exportedAt: new Date().toISOString(),
      suppliers: current.suppliers.map(supplier => includeSecrets ? { ...supplier } : { ...supplier, apiKey: undefined }),
    }
  }

  private write(suppliers: LocalSupplier[]) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({ format: supplierFormat, suppliers }, null, 2) + '\n'
    if (Buffer.byteLength(payload) > MAX_FILE_BYTES) throw new ServiceError(413, '供应配置超过大小上限')
    const target = resolve(this.file)
    if (!isAbsolute(target) || basename(target) !== 'suppliers.json') throw new ServiceError(500, '供应配置路径无效')
    const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`)
    writeFileSync(temporary, payload, { mode: 0o600 })
    renameSync(temporary, target)
    try { chmodSync(target, 0o600) } catch { /* Windows 文件权限由安装目录继承。 */ }
  }
}

export interface ResolvedLocalSupplier {
  env: NodeJS.ProcessEnv
  args: string[]
  wireModel: string
  provider: SupplierProvider
  modelProvider?: string
}

/** 和宿主供应接口相同的注入约定，但凭据来自本机供应文件。 */
export function resolveLocalSupplier(supplier: LocalSupplier, model: string, signal?: AbortSignal): ResolvedLocalSupplier {
  signal?.throwIfAborted()
  const wireModel = supplier.wireModels?.[model] ?? model
  if (!validModelId(wireModel)) throw new Error('model unavailable: 供应模型无效')
  const env: NodeJS.ProcessEnv = { ...supplier.env }
  const args: string[] = []
  if (supplier.provider === 'account') {
    if (supplier.harness !== 'codex') throw new Error('model unavailable: 供应账号方式无效')
    args.push('-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"')
    return { env, args, wireModel, provider: supplier.provider, modelProvider: 'openai' }
  }
  if (!supplier.baseUrl || !supplier.apiKey) throw new Error('model unavailable: 本机供应缺少地址或密钥')
  if (supplier.harness === 'claude-code') {
    env.ANTHROPIC_BASE_URL = supplier.baseUrl
    env.ANTHROPIC_API_KEY = ''
    env.ANTHROPIC_AUTH_TOKEN = supplier.apiKey
    env.ANTHROPIC_CUSTOM_HEADERS = supplier.env?.ANTHROPIC_CUSTOM_HEADERS ?? ''
    if (supplier.provider === 'opencode-go') env.ANTHROPIC_CUSTOM_HEADERS = `x-opencode-session: ${randomUUID()}`
    return { env, args, wireModel, provider: supplier.provider }
  }
  if (supplier.harness === 'dsh') {
    env.DEEPSEEK_BASE_URL = supplier.baseUrl
    env.DEEPSEEK_API_KEY = supplier.apiKey
    return { env, args, wireModel, provider: supplier.provider }
  }
  const id = 'lingnet_' + createHash('sha256').update(`${supplier.id}\n${supplier.baseUrl}`).digest('hex').slice(0, 16)
  const prefix = `model_providers.${id}`
  args.push('-c', 'model_provider=' + JSON.stringify(id), '-c', `${prefix}.name="LingNet"`,
    '-c', `${prefix}.base_url=${JSON.stringify(supplier.baseUrl)}`, '-c', `${prefix}.env_key="LINGNET_CODEX_API_KEY"`,
    '-c', `${prefix}.wire_api="responses"`)
  if (supplier.provider === 'opencode-go') args.push('-c', `${prefix}.http_headers.x-opencode-session="${randomUUID()}"`)
  env.LINGNET_CODEX_API_KEY = supplier.apiKey
  return { env, args, wireModel, provider: supplier.provider, modelProvider: id }
}
