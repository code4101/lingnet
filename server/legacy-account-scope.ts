import { harnesses, keyOf, type SessionRef } from '../src/domain.ts'

export type LegacyAccountScope = { source: string; owner: string; tokenEnv?: string; sessions: SessionRef[] }

export function accountCapturePlan(value: unknown, accounts: Map<string, string>, label: string, tokenName: RegExp,
  allowLocal = false): LegacyAccountScope[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 128) throw new Error(label + '迁移最多 128 个旧版账号')
  const sources = new Set<string>()
  const credentials = new Set<string>()
  let sessions = 0
  return value.map(row => {
    const { source, tokenEnv, sessions: requested } = row ?? {}
    const owner = accounts.get(source)
    const tokenValid = typeof tokenEnv === 'string' && tokenName.test(tokenEnv) && !credentials.has(tokenEnv)
    if (!owner || sources.has(source) || (!tokenValid && !(allowLocal && tokenEnv === undefined))) {
      throw new Error(label + '要求明确的旧账号映射及独立凭据环境变量')
    }
    if (!Array.isArray(requested) || !requested.length || (sessions += requested.length) > 8192) {
      throw new Error(label + '须明确选择会话，总计最多 8192 项')
    }
    const keys = new Set<string>()
    const targets = requested.map(target => {
      if (!harnesses.includes(target?.ai) || typeof target?.id !== 'string' || !/^[\w-]{1,100}$/.test(target.id)) {
        throw new Error(label + '中的会话地址无效')
      }
      const result: SessionRef = { ai: target.ai, id: target.id }
      if (keys.has(keyOf(result))) throw new Error(label + '不能重复选择会话')
      keys.add(keyOf(result))
      return result
    })
    sources.add(source)
    if (tokenEnv) credentials.add(tokenEnv)
    return { source, owner, tokenEnv, sessions: targets }
  })
}
