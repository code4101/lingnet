import type { Harness } from './domain.ts'

/** 供应只保存在本机工作区；这个文件格式也是导出、导入的唯一格式。 */
export const supplierFormat = 'lingnet.suppliers.v1'

export const supplierProviders = ['account', 'openai', 'anthropic', 'deepseek', 'opencode-go'] as const
export type SupplierProvider = typeof supplierProviders[number]

export interface LocalSupplier {
  id: string
  label: string
  harness: Harness
  provider: SupplierProvider
  baseUrl?: string
  /** 仅存于本机文件与导出文件；读取接口只返回 hasCredential。 */
  apiKey?: string
  models: string[]
  defaultModel: string
  efforts?: string[]
  /** 页面展示的模型名 -> 上游实际模型名。 */
  wireModels?: Record<string, string>
  env?: Record<string, string>
}

export type LocalSupplierView = Omit<LocalSupplier, 'apiKey'> & { hasCredential: boolean }

export interface SupplierSettings {
  format: typeof supplierFormat
  suppliers: LocalSupplierView[]
  error?: string
}

export interface SupplierDocument {
  format: typeof supplierFormat
  exportedAt?: string
  suppliers: LocalSupplier[]
}

export const supplierProviderLabel: Record<SupplierProvider, string> = {
  account: '账号登录',
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic 兼容',
  deepseek: 'DeepSeek',
  'opencode-go': 'OpenCode Go',
}

const providerChoices: Record<Harness, SupplierProvider[]> = {
  codex: ['account', 'openai', 'opencode-go'],
  'claude-code': ['anthropic', 'opencode-go'],
  dsh: ['deepseek', 'opencode-go'],
}

export const providersFor = (harness: Harness) => providerChoices[harness]
