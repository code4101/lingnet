import { harnesses, harnessLabel, type Harness } from '../src/domain.ts'
import type { CombinationPolicy } from '../src/combination-settings.ts'
import { validateCombinationPolicy } from './runtime-combination.ts'

export const combinationTransferFormat = 'lingnet.combinations.v1'

/** 搭配只随本机工作区保存；导出文件用于换机或备份，不包含供应密钥。 */
export interface CombinationTransfer {
  format: typeof combinationTransferFormat
  exportedAt: string
  policies: Partial<Record<Harness, CombinationPolicy>>
}

export function combinationTransfer(policies: Partial<Record<Harness, CombinationPolicy>>,
  exportedAt = new Date().toISOString()): CombinationTransfer {
  return { format: combinationTransferFormat, exportedAt, policies }
}

/** 先按文件自身校验结构；模型与供应是否可用由本机运行器再核验。 */
export function readCombinationTransfer(value: unknown): Partial<Record<Harness, CombinationPolicy>> {
  const row = value as Partial<CombinationTransfer> | undefined
  if (!row || row.format !== combinationTransferFormat || !row.policies || typeof row.policies !== 'object' ||
      Array.isArray(row.policies)) throw new Error('搭配文件格式不受支持')
  const entries = Object.entries(row.policies)
  if (entries.length > harnesses.length) throw new Error('搭配文件包含未知运行器')
  const policies: Partial<Record<Harness, CombinationPolicy>> = {}
  for (const [ai, policy] of entries) {
    if (!harnesses.includes(ai as Harness)) throw new Error('搭配文件包含未知运行器：' + ai)
    try {
      policies[ai as Harness] = validateCombinationPolicy(policy, ai as Harness)
    } catch (error) {
      throw new Error(harnessLabel[ai as Harness] + '：' + (error instanceof Error ? error.message : '搭配配置无效'))
    }
  }
  return policies
}
