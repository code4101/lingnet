import { harnesses, keyOf, type SessionRef } from '../src/domain.ts'
import type { LegacyAccountScope } from './legacy-account-scope.ts'
import { boundedLegacyBody } from './legacy-reader.ts'
import { legacySnapshotCommand, readLegacySnapshotCopyId } from './legacy-snapshot-command.ts'

type Category = 'memos' | 'excerpts' | 'documents'
const categories = ['memos', 'excerpts', 'documents'] as const
type PrivateScope = SessionRef & { owner: string } & Record<Category, number>
type PrivateCensus = { node: string; scopes: PrivateScope[]; copyId?: string }
export type LegacyPrivateCensus = () => Promise<PrivateCensus>
const sessionKey = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const ownerKey = /^[^\u0000-\u001f\u007f]{0,160}$/
const scopeKey = (owner: string, target: SessionRef) => JSON.stringify([owner, keyOf(target)])

export function parseLegacyPrivateScope(data: unknown): PrivateCensus {
  const input = data as { format?: unknown; node_id?: unknown; scopes?: unknown; copy_id?: unknown } | null
  if (input?.format !== 'lingnet-private-scope-v1' || typeof input.node_id !== 'string' || !sessionKey.test(input.node_id) ||
    !Array.isArray(input.scopes) || input.scopes.length > 8192) throw new Error('旧版私人数据清点格式无效')
  const copyId = readLegacySnapshotCopyId(input.copy_id, '旧版私人数据清点')
  const seen = new Set<string>()
  const scopes = input.scopes.map((row): PrivateScope => {
    const { owner, ai, id, memos, excerpts, documents } = row ?? {}
    if (typeof owner !== 'string' || !ownerKey.test(owner) || owner.trim() !== owner || owner === '@standalone' ||
      typeof ai !== 'string' || !sessionKey.test(ai) || typeof id !== 'string' || !sessionKey.test(id) ||
      ![memos, excerpts, documents].every(count => Number.isSafeInteger(count) && count >= 0 && count <= 1_000_000_000) ||
      ![memos, excerpts, documents].some(Boolean)) throw new Error('旧版私人数据清点含无效的账号会话范围')
    const target = { ai, id } as SessionRef
    const key = scopeKey(owner, target)
    if (seen.has(key)) throw new Error('旧版私人数据清点包含重复范围')
    seen.add(key)
    return { ...target, owner, memos, excerpts, documents }
  })
  return { node: input.node_id, scopes, ...(copyId ? { copyId } : {}) }
}

export function legacyPrivateCensus(python: string, dataDir: string): LegacyPrivateCensus {
  const run = legacySnapshotCommand(python, dataDir, 'audit-session-private-scope', '旧版私人数据清点')
  return () => run(null, async stream => parseLegacyPrivateScope(JSON.parse(
    (await boundedLegacyBody(stream, 8 * 1024 * 1024)).toString('utf8'))))
}

export function reportLegacyPrivateScope({ scopes, node }: PrivateCensus, baseline?: {
  node: string; targets: readonly SessionRef[]; cards: LegacyAccountScope[]; documents: LegacyAccountScope[]
}) {
  if (baseline && baseline.node !== node) throw new Error('私人数据清点节点与全量目录封存不一致')
  const counts = { memos: 0, excerpts: 0, documents: 0 }
  const owners = new Set<string>()
  const targets = new Set(baseline?.targets.map(keyOf))
  const accountScopes = (rows: LegacyAccountScope[]) => new Set(rows.flatMap(row =>
    row.sessions.map(target => scopeKey(row.source === '@standalone' ? '' : row.source, target))))
  const cards = accountScopes(baseline?.cards ?? [])
  const documents = accountScopes(baseline?.documents ?? [])
  let gaps = 0
  const examples = []
  for (const scope of scopes) {
    owners.add(scope.owner)
    for (const field of categories) counts[field] += scope[field]
    if (!baseline) continue
    const key = scopeKey(scope.owner, scope)
    const reasons = [
      ...(!harnesses.includes(scope.ai) || !targets.has(keyOf(scope)) ? ['not-in-catalog'] : []),
      ...((scope.memos || scope.excerpts) && !cards.has(key) ? ['missing-cards'] : []),
      ...(scope.documents && !documents.has(key) ? ['missing-documents'] : []),
      ...(scope.memos + scope.excerpts > 4096 || scope.documents > 4096 ? ['over-capacity'] : []),
    ]
    if (reasons.length) {
      gaps++
      if (examples.length < 40) examples.push({ ...scope, reasons })
    }
  }
  return { node, accounts: owners.size, scopes: scopes.length, ...counts,
    ...(baseline ? { complete: gaps === 0, gaps, examples } : {}) }
}
