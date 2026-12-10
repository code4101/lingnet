import { posix, win32 } from 'node:path'
import { keyOf, type SessionDocument, type SessionRef } from '../src/domain.ts'
import { LegacyReader } from './legacy-reader.ts'
import { accountCapturePlan, type LegacyAccountScope } from './legacy-account-scope.ts'

export type LegacyDocumentGroup = { session: SessionRef; owner: string; items: SessionDocument[] }
export function documentCapturePlan(value: unknown, accounts: Map<string, string>) {
  return accountCapturePlan(value, accounts, '私人文件引用', /^LINGNET_LEGACY_DOCUMENT_TOKEN_[A-Z0-9_]{1,64}$/)
}

export function legacyDocumentReference(item: Partial<SessionDocument> | null | undefined): SessionDocument {
  const { path, kind, name } = item ?? {}
  if (typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path) ||
    (!posix.isAbsolute(path) && !(win32.isAbsolute(path) && win32.parse(path).root.length > 1)) ||
    (kind !== 'file' && kind !== 'directory') || typeof name !== 'string' ||
    !name || name.length > 4096 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('旧版私人文件引用格式无效')
  return { path, kind, name }
}

function documents(data: unknown): SessionDocument[] {
  if (!Array.isArray(data) || data.length > 4096) throw new Error('旧版私人文件引用无效或超出容量上限')
  const paths = new Set<string>()
  return data.map(item => {
    const reference = legacyDocumentReference(item)
    if (paths.has(reference.path)) throw new Error('旧版私人文件引用路径重复')
    paths.add(reference.path)
    return reference
  }).sort((left, right) => left.path < right.path ? -1 : left.path === right.path ? 0 : 1)
}

export async function captureLegacyDocuments(plan: LegacyAccountScope[], targets: SessionRef[], sourceOrigin: string | undefined,
  env: NodeJS.ProcessEnv): Promise<LegacyDocumentGroup[]> {
  if (!plan.length) return []
  if (!sourceOrigin || !env.LINGNET_LEGACY_URL || new URL(env.LINGNET_LEGACY_URL).origin !== sourceOrigin) {
    throw new Error('私人文件引用必须从此批量候选所绑定的旧版入口读取')
  }
  const available = new Set(targets.map(keyOf))
  const groups: LegacyDocumentGroup[] = []
  const recheck: (() => Promise<void>)[] = []
  let bytes = 0
  for (const account of plan) {
    if (account.sessions.some(target => !available.has(keyOf(target)))) {
      throw new Error('私人文件引用包含不在候选中的会话')
    }
    const token = account.tokenEnv && env[account.tokenEnv]
    if (!token || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error('缺少有效的旧版管理员凭据')
    const reader = new LegacyReader(env.LINGNET_LEGACY_URL, token)
    async function verifyViewer() {
      const viewer = await reader.migrationViewer() as { id?: unknown; superuser?: unknown } | null | undefined
      if (viewer?.id !== account.source || viewer.superuser !== true) throw new Error('旧版登录身份与私人文件引用的管理员映射不符')
    }
    await verifyViewer()
    const captured: LegacyDocumentGroup[] = []
    for (const session of account.sessions) {
      const items = documents(await reader.migrationDocumentReferences(session))
      bytes += Buffer.byteLength(JSON.stringify(items))
      if (bytes > 32 * 1024 * 1024) throw new Error('旧版私人文件引用累计超过 32 MiB')
      captured.push({ session, owner: account.owner, items })
    }
    recheck.push(async () => {
      await verifyViewer()
      for (const group of captured) {
        const refreshed = documents(await reader.migrationDocumentReferences(group.session))
        if (JSON.stringify(refreshed) !== JSON.stringify(group.items)) throw new Error('旧版私人文件引用在迁移期间变化')
      }
      await verifyViewer()
    })
    groups.push(...captured)
  }
  for (const verify of recheck) await verify()
  return groups
}
