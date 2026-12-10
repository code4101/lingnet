import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { keyOf, type SessionRef } from '../src/domain.ts'
import type { LegacyAccountScope } from './legacy-account-scope.ts'
import { LegacyReader } from './legacy-reader.ts'
import { taskExportRows } from './legacy-peer-task-stream.ts'
import { legacySnapshotCommand, readLegacySnapshotCopyId } from './legacy-snapshot-command.ts'

export type LegacyPersonalCard = { id: string; text: string } &
  ({ kind: 'memo' } | { kind: 'excerpt'; role: 'user' | 'assistant' })
export type LegacyPersonalGroup = { session: SessionRef; owner: string; cards: LegacyPersonalCard[] }
export type LegacyPersonalSource = (plan: LegacyAccountScope[], node: string) => Promise<{
  groups: LegacyPersonalGroup[]; sha256: string; copyId?: string
}>

const validId = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= 125 && !/[\x00-\x1f\x7f]/.test(value)
const validExcerptId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\p{L}\p{N}_-]{1,120}(?:#\d{1,4})?$/u.test(value)

const textWithin = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length <= limit * 2 && [...value].length <= limit

const capacity = 32 * 1024 * 1024

function memoCard(data: unknown): LegacyPersonalCard {
  const row = data as { id?: unknown; text?: unknown } | null
  if (!validId(row?.id) || !textWithin(row.text, 20_000)) throw new Error('旧版备忘编号或正文无效')
  return { kind: 'memo', id: row.id, text: row.text }
}

function excerptCard(data: unknown): Extract<LegacyPersonalCard, { kind: 'excerpt' }> {
  const row = data as { message_id?: unknown; text?: unknown; role?: unknown } | null
  if (!validExcerptId(row?.message_id) || !textWithin(row.text, 40_000) || (row.role !== 'user' && row.role !== 'assistant')) {
    throw new Error('旧版摘录编号、角色或正文无效')
  }
  return { kind: 'excerpt', id: row.message_id, text: row.text, role: row.role }
}

async function readCards(reader: LegacyReader, session: SessionRef, remaining: number) {
  const [memos, excerpts] = await Promise.all([
    reader.migrationPersonalCards(session, 'memos'),
    reader.migrationPersonalCards(session, 'excerpts'),
  ])
  if (!Array.isArray(memos) || !Array.isArray(excerpts) || memos.length + excerpts.length > 4096) {
    throw new Error('旧版私人卡片列表无效或超出容量')
  }
  const cards: LegacyPersonalCard[] = []
  let bytes = 0
  function add(card: LegacyPersonalCard) {
    bytes += Buffer.byteLength(JSON.stringify(card))
    if (bytes > remaining) throw new Error('旧版私人卡片累计超过 32 MiB')
    cards.push(card)
  }
  const ids = new Set<string>()
  for (const memo of memos) {
    const card = memoCard(memo)
    if (ids.has(card.id)) throw new Error('旧版备忘编号重复')
    ids.add(card.id)
    add(card)
  }
  ids.clear()
  for (const excerpt of excerpts) {
    const { message_id: id, role, text: preview } = excerpt ?? {}
    if (!validExcerptId(id) || ids.has(id) || (role !== 'user' && role !== 'assistant') || !textWithin(preview, 240)) {
      throw new Error('旧版摘录列表编号、角色或摘要无效')
    }
    ids.add(id)
    const item = excerptCard(await reader.migrationPersonalCards(session, 'excerpts', id))
    if (item.id !== id || item.role !== role ||
      [...item.text.split('\0', 1)[0]!].slice(0, 240).join('') !== preview) {
      throw new Error('旧版摘录完整正文与列表不一致')
    }
    add(item)
  }
  return { cards, bytes }
}

export function legacyPersonalSource(python: string, dataDir: string): LegacyPersonalSource {
  const run = legacySnapshotCommand(python, dataDir, 'export-session-cards', '旧版私人卡片快照')
  return async (plan, node) => {
    const selections = plan.flatMap(account => account.sessions.map(session => ({
      owner: account.source === '@standalone' ? '' : account.source, ...session,
    })))
    const destination = new Map(plan.map(account => [account.source === '@standalone' ? '' : account.source, account.owner]))
    return run(selections, async stream => {
      const hash = createHash('sha256')
      const groups: LegacyPersonalGroup[] = []
      let started = false, ended = false, bytes = 0
      let copyId: string | undefined
      for await (const frame of taskExportRows(stream, '旧版私人卡片快照')) {
        if (!frame || typeof frame !== 'object' || Array.isArray(frame) || ended) throw new Error('旧版私人卡片快照帧顺序无效')
        const row = frame as Record<string, unknown>
        let content = row
        if (!started) {
          if (row.type !== 'header' || row.format !== 'lingnet-session-cards-v1' || row.node_id !== node) {
            throw new Error('私人卡片快照与旧版在线节点身份不一致或格式不符')
          }
          const { copy_id: copy, ...header } = row
          copyId = readLegacySnapshotCopyId(copy, '旧版私人卡片快照')
          content = header
          started = true
        } else if (row.type === 'end') {
          if (row.sessions !== selections.length || groups.length !== selections.length) {
            throw new Error('旧版私人卡片快照范围不完整')
          }
          ended = true
        } else {
          const selected = selections[groups.length]
          if (!selected || row.type !== 'session' || row.owner !== selected.owner || row.ai !== selected.ai || row.id !== selected.id ||
            !Array.isArray(row.memos) || !Array.isArray(row.excerpts) || row.memos.length + row.excerpts.length > 4096) {
            throw new Error('旧版私人卡片快照范围或格式无效')
          }
          const cards = [...row.memos.map(memoCard), ...row.excerpts.map(excerptCard)]
          if (new Set(cards.map(card => card.kind + '/' + card.id)).size !== cards.length) throw new Error('旧版私人卡片编号重复')
          groups.push({ session: { ai: selected.ai, id: selected.id }, owner: destination.get(selected.owner)!, cards })
        }
        const line = JSON.stringify(content) + '\n'
        bytes += Buffer.byteLength(line)
        if (bytes > capacity) throw new Error('旧版私人卡片快照超过 32 MiB')
        hash.update(line)
      }
      if (!ended) throw new Error('旧版私人卡片快照缺少完整的结束记录')
      return { groups, sha256: hash.digest('hex'), ...(copyId ? { copyId } : {}) }
    })
  }
}

export async function captureLegacyPersonalCards(plan: LegacyAccountScope[], targets: SessionRef[],
  sourceOrigin: string | undefined, env: NodeJS.ProcessEnv, source?: LegacyPersonalSource, expectedNode?: string,
  expectedCopyId?: string): Promise<{
    groups: LegacyPersonalGroup[]; sourceSha256?: string; verify?: () => Promise<void>
  }> {
  if (!plan.length) {
    if (source) throw new Error('私人卡片快照要求选定要迁移的账号会话')
    return { groups: [] }
  }
  if (!sourceOrigin || !env.LINGNET_LEGACY_URL || new URL(env.LINGNET_LEGACY_URL).origin !== sourceOrigin) {
    throw new Error('私人卡片必须从此批量候选所绑定的旧版入口读取')
  }
  const available = new Set(targets.map(keyOf))
  if (plan.some(account => account.sessions.some(target => !available.has(keyOf(target))))) {
    throw new Error('私人卡片包含不在候选中的会话')
  }
  if (source) {
    if (plan.some(account => account.tokenEnv !== undefined)) throw new Error('读取本机私人卡片快照时，账号选择不需要 tokenEnv')
    const token = env.LINGNET_LEGACY_TOKEN
    if (!token || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error('私人卡片快照需要旧版管理令牌绑定节点身份')
    const reader = new LegacyReader(env.LINGNET_LEGACY_URL, token)
    const node = await reader.migrationNodeId()
    if (expectedNode && node !== expectedNode) throw new Error('私人卡片来源节点与批量候选不符')
    const first = await source(plan, node)
    if (expectedCopyId && first.copyId !== expectedCopyId) throw new Error('私人卡片快照与停写镜像必须来自同一份迁移副本')
    return { groups: first.groups, sourceSha256: first.sha256, verify: async () => {
      if (node !== await reader.migrationNodeId()) throw new Error('旧版私人卡片快照在迁移期间变化')
      const current = await source(plan, node)
      if (current.copyId !== first.copyId) throw new Error('私人卡片快照与首次读取必须来自同一份迁移副本')
      if (first.sha256 !== current.sha256) {
        throw new Error('旧版私人卡片快照在迁移期间变化')
      }
    } }
  }
  const groups: LegacyPersonalGroup[] = []
  const recheck: (() => Promise<void>)[] = []
  let bytes = 0
  for (const account of plan) {
    const token = account.tokenEnv && env[account.tokenEnv]
    if (!token || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error('缺少有效的旧版私人卡片账号凭据')
    const reader = new LegacyReader(env.LINGNET_LEGACY_URL, token)
    async function verifyViewer() {
      const viewer = await reader.migrationViewer() as { id?: unknown } | null | undefined
      const matches = account.source === '@standalone' ? viewer === null : viewer?.id === account.source
      if (!matches) throw new Error('旧版登录身份与私人卡片账号映射不符')
    }
    await verifyViewer()
    const captured: LegacyPersonalGroup[] = []
    for (const session of account.sessions) {
      const snapshot = await readCards(reader, session, capacity - bytes)
      bytes += snapshot.bytes
      captured.push({ session, owner: account.owner, cards: snapshot.cards })
    }
    recheck.push(async () => {
      await verifyViewer()
      for (const group of captured) {
        const refreshed = await readCards(reader, group.session, capacity)
        if (!isDeepStrictEqual(refreshed.cards, group.cards)) throw new Error('旧版私人卡片在迁移期间变化')
      }
      await verifyViewer()
    })
    groups.push(...captured)
  }
  for (const verify of recheck) await verify()
  return { groups }
}
