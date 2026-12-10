import type { Harness } from '../src/domain.ts'

export interface QuotaConfig {
  url: string | undefined
  token: string
  mapping: string
  pollMs: number
  managedQuota: ((ai: Harness, supplier: string | null) => string | undefined) | undefined
}

export interface QuotaConfigHost {
  /** 入口是否处于原生工作区；演示运行器不会创建配额客户端。 */
  native: boolean
  /** 是否为持久工作区上的原生运行器；托管配额只在这类实例上可用。 */
  persistent: boolean
  legacyResource(ai: Harness, supplier: string | null): string | undefined
}

function pollMs(env: NodeJS.ProcessEnv) {
  const value = Number(env.LINGNET_QUOTA_POLL_MS ?? 30_000)
  if (!Number.isSafeInteger(value) || value < 1000 || value > 300_000) {
    throw new Error('LINGNET_QUOTA_POLL_MS 必须是 1000–300000 的整数')
  }
  return value
}

/**
 * 配额接口、令牌、映射与轮询周期一次解析。与原入口一致，只有原生工作区且配置了
 * 接口时才校验轮询周期；托管配额仍按宿主能力决定是否生成回退查询。
 */
export function quotaConfig(env: NodeJS.ProcessEnv, host: QuotaConfigHost): QuotaConfig {
  const url = env.LINGNET_QUOTA_URL
  return {
    url,
    token: env.LINGNET_QUOTA_TOKEN ?? '',
    mapping: env.LINGNET_QUOTA_MAPPING ?? '{}',
    pollMs: host.native && url ? pollMs(env) : 30_000,
    managedQuota: env.LINGNET_MANAGED_QUOTA === '1' && host.persistent
      ? (ai, supplier) => host.legacyResource(ai, supplier) : undefined,
  }
}
