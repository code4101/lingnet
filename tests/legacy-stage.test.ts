import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readLegacyFolderRepair, stageLegacyFolderRepair } from '../server/legacy-folder-repair.ts'
import { LegacyAgentEvidence } from '../server/legacy-agent-evidence.ts'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync, zstdCompressSync } from 'node:zlib'
import { captureLegacyAgentRepair, stageLegacyBatch, stageLegacyFolders, stageLegacyHistory, verifiedLegacyBatch, verifyLegacyHistory,
  verifyStoppedLegacySource } from '../server/legacy-stage.ts'
import { projectLegacyWebCards } from '../server/legacy-web-rollback-cards.ts'
import { exportLegacyWebRollback } from '../server/legacy-web-rollback.ts'
import { activateLegacyHostedTakeover, auditLegacyAclAccounts, stageLegacyAcl, stageLegacyHostedTakeover, stageLegacyWriteRehearsal,
  verifyLegacyAcl, verifyLegacyHostedTakeover } from '../server/legacy-acl.ts'
import { Repository } from '../server/repository.ts'
import type { LegacyPeerTakeover } from '../server/peer-task-queue.ts'
import type { LegacyPeerThreadBinding } from '../server/legacy-peer-task-takeover.ts'
import { PeerMessages } from '../server/peer-messages.ts'
import { PeerTransfers } from '../server/peer-transfers.ts'
import { sealCombinationStage } from '../server/runtime-combination.ts'
import { combinationSupplier } from '../server/runtime-model.ts'
import { auditStoppedNativeThreads, verifyHostedThread } from '../server/legacy-hosted-threads.ts'
import { backupWorkspace } from '../server/storage-snapshot.ts'
import { legacyAttemptInput, planLegacyContinuation } from '../server/legacy-outbox.ts'
import { readLegacyDeliveryStream, type LegacyDeliverySource } from '../server/legacy-delivery-source.ts'
import { legacyTerminalSource, readLegacyTerminalStream, type LegacyTerminalSource } from '../server/legacy-terminal-source.ts'
import { captureLegacyPersonalCards } from '../server/legacy-personal-cards.ts'
import { parseLegacyPrivateScope } from '../server/legacy-private-scope.ts'
import { keyOf, type LegacyCheckpoint } from '../src/domain.ts'
import { listening } from './peer-fixture.ts'
import { streamClaude } from './legacy-claude-takeover-fixture.ts'

const target = { ai: 'codex', id: 'older-history' } as const
const branch = { ai: 'codex', id: '00000000-0000-7000-8000-000000000131' } as const
const archive = { ai: 'claude-code', id: '00000000-0000-4000-8000-000000000132' } as const
const token = 'test-stage-token'
const path = '/api/lingnet/admin'
const stride = 1_000_000_000
const now = 1795581000
const textFile = Buffer.from('archive file')
const oldPeerFilePath = join(tmpdir(), 'lingnet-legacy-original', '附件.txt')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZ0AAAAASUVORK5CYII=', 'base64')
const session = { ai: target.ai, id: target.id, folder: 'source', name: '旧会话', status: 'idle', updated_at: now, cwd: 'C:/old/workspace' }
const unpausedItem = { ai: target.ai, session_id: target.id, id: 'stopped-unpaused-item', state: 'pending',
  text: '停写前等待中的消息', request_id: 'stopped-unpaused-request', kind: 'message', channel: 'chat',
  created_at: now, options: {}, attachments: [], comments: [] }
const cli = fileURLToPath(new URL('../server/recovery-cli.ts', import.meta.url))
const execute = promisify(execFile)
const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT
const legacyPython = process.env.LINGNET_TEST_LEGACY_PYTHON

function fixture() {
  const updates = { active: false, queued: false, changed: false, omittedTraceChanged: false, toolHistory: false, toolBodyChanged: false,
    agentHistory: false as boolean | 'tools-only',
    corrupt: false, gap: false, missing: false, historyFileChanged: false,
    historyUnavailable: 0, disconnectHistoryReview: undefined as (() => void) | undefined,
    longHistory: false, rejectWideHistoryHead: false,
    longHistoryStream: '' as '' | 'complete' | 'truncated-review' | 'tool-proof-drift',
    batch: false, emptyFolder: false, archivePages: false, archiveChanged: false, activeCatalogChanged: false,
    completeCensus: false, restrictedViewer: false, lateArchive: false, lateUnboundRun: false,
    privateDocumentChanged: false, privateMemoChanged: false, privateReaderMemoAdded: false,
    mirror: '', mirrorCopy: '', nextMirrorCopy: '', privateMirrorCopy: '', archiveAudience: '', goals: false, goalTokens: 3141,
    stoppedUnpaused: false, displayLimit: 7, stoppedQueues: {} as Partial<Record<string, { manual_paused: boolean;
      items: (Omit<typeof unpausedItem, 'session_id'> & { session_id: string; not_before?: number })[] }>>,
    aclChanged: false, aclDenied: false,
    aclMode: '' as '' | 'default' | 'empty' | 'unbound', orderChanged: false,
    feedbackChanged: false, feedbackScope: false, feedbackOrphan: false, feedbackRole: false, feedbackDuplicate: false,
    feedbackIncomplete: false, favoritesChanged: false, favoritesOrphan: false, favoritesScope: false, categoriesChanged: false,
    sealedOutbox: false, oldDeliveryApi: false, livePlan: '', outboxUnpaused: false, outboxFileChanged: false, settingsChanged: false,
    savedPermission: '', settingsMissing: false, exportOtherSettings: false, peerHistory: false,
    draft: false, draftRegistered: true, draftHasReceipt: false, draftStarts: false, draftRegistrationExpiresAt: 0,
    cards: false, cardDrift: false,
    planner: false, plannerResource: '', plannerMissing: false }
  const requests: string[] = []
  const historyLimits: number[] = []
  const streamLimits: number[] = []
  const longPage = (end: number, limit: number) => {
    const start = Math.max(0, end - limit)
    return { start, total: 4001, items: Array.from({ length: end - start }, (_, i) => {
      const position = start + i
      return { kind: 'user', mid: position === 0 ? 'old-question' : 'long-' + position, ts: now, text: '迁移记录 ' + position }
    }) }
  }
  let newestReads = 0
  let toolBodyReads = 0
  let aclReads = 0
  let catalogReads = 0
  const feedbackReads = new Map<string, number>()
  let favoriteReads = 0
  let categoryReads = 0
  let queuedFileReads = 0
  let historicalFileReads = 0
  let settingsReads = 0
  let laterArchiveReads = 0
  let memoReads = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1')
    requests.push(req.method + ' ' + url.pathname)
    const account = updates.cards && /^Bearer cards-(owner-1|reader-3|standalone)$/.exec(req.headers.authorization ?? '')?.[1]
    if (!account && req.headers.authorization !== 'Bearer ' + token) { res.writeHead(403).end(); return }
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const json = (data: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    const route = url.pathname.slice(path.length)
    if (updates.peerHistory) {
      if (route === '/messages') return json([{ key: 'remote-node', peer_id: 'original-pair' }])
      if (route === '/messages/remote-node') {
        const base = { peer_key: 'original-pair', peer_name: '原配对', created_at: now, read_at: now + 1,
          text: '节点旧收件', direction: 'in', status: 'received', error: '' }
        const file = { ...base, kind: 'file', file_name: '附件.txt', file_path: oldPeerFilePath, file_size: textFile.length, done_bytes: textFile.length,
          sha256: createHash('sha256').update(textFile).digest('hex') }
        return json([{ ...base, id: 'old-peer-text', kind: 'text' },
          { ...file, id: 'oldpeerfile001' }, { ...file, id: 'oldpeerpending01', direction: 'out', status: 'sending' }])
      }
      if (route === '/transfers/oldpeerfile001/download') return res.writeHead(200, { 'Content-Length': textFile.length }).end(textFile)
    }
    if (route === '/node') return json({ config: { node_id: 'legacy-node' } })
    if (route === '/session-triggers' && updates.goals) return json([{ ai: branch.ai, session_id: branch.id,
      name: '工程维护', label: '工程维护', message: '接续已保存任务', event_template: '{reason}',
      enabled: true, observer: '业务事件', schedule: { kind: 'event' }, next_time: null, revision: 7 }])
    if (route === '/session-triggers' && updates.stoppedUnpaused) return json([])
    if (route === '/migration-mirror' && updates.mirror) {
      const copyId = updates.mirrorCopy
      if (updates.nextMirrorCopy) updates.mirrorCopy = updates.nextMirrorCopy
      return json({ format: 'lingnet-migration-mirror-v1', node_id: 'legacy-node', dispatch: false,
        source_mode: updates.mirror, ...(copyId ? { copy_id: copyId } : {}),
        ...(updates.archiveAudience ? { archive_audience: updates.archiveAudience } : {}) })
    }
    if (route.endsWith('/runs') && updates.completeCensus) {
      return json(updates.lateUnboundRun && catalogReads > 1 && route === '/chat/codex/runs'
        ? [{ ai: 'codex', session_id: null, done: false }] : [])
    }
    const base = `/chat/codex/sessions/${target.id}`
    if (route === base + '/goal' && updates.goals) return json({ goal: { status: 'active', objective: '保留已有进度',
      token_budget: 7000, tokens_used: updates.goalTokens, time_used_seconds: 234, updated_at_ms: now * 1000 + 127 },
      cadence_seconds: 45.5, maintenance: null })
    if (route === `/chat/codex/sessions/${branch.id}/goal` && updates.goals) return json({ goal: null,
      maintenance: { name: '检查维护事件', session_id: branch.id } })
    if (route.endsWith('/goal') && updates.stoppedUnpaused) return json({ goal: null })
    const user = { mid: 'later-question', kind: 'user', ts: now, text: `新原生线程\n\n附件（已保存在本机）：\n- C:/uploads/a.txt（证据.txt，${textFile.length} 字节）` }
    if (route === '/sessions') {
      catalogReads++
      const web = updates.batch ? [session, { ...session, ...branch, parent: target, name: '子会话' }]
        : [updates.draft ? { ...session, cwd: '', created_at: now, replaces: updates.draftRegistered &&
          (!updates.draftRegistrationExpiresAt || catalogReads < updates.draftRegistrationExpiresAt) ? [] : ['preceding'] } : session]
      if (updates.activeCatalogChanged && catalogReads > 1) web[0] = { ...web[0]!, updated_at: now + 1 }
      if (updates.orderChanged && catalogReads > 1) web.reverse()
      return json({
        folders: [
          { id: 'source', name: '旧分组', default_cwd: session.cwd,
            settings: { harness: 'codex', limit: updates.displayLimit, configs: {
              codex: { effort: 'medium', resource: 'legacy-fixed', permission_mode: 'danger-full-access' },
              'claude-code': { model: 'old-claude', effort: 'low', resource: '', permission_mode: 'bypassPermissions' },
            } } },
          ...(updates.emptyFolder ? [{ id: 'empty', name: '空分组' }] : []),
        ],
        folder_sorts: { source: 'updated' }, web, terminal: [], auto: [],
        viewer: account === 'standalone' ? null : account ? { id: account, superuser: account === 'owner-1' } : updates.completeCensus
          ? { id: 'migration-admin', superuser: !updates.restrictedViewer } : undefined,
      })
    }
    if (account && route === base + '/memos') {
      if (account === 'standalone') return json([{ id: 'standalone-memo', text: '旧单机备忘' }])
      if (account === 'reader-3' && updates.privateReaderMemoAdded) return json([{ id: 'new-memo', text: '新备忘' }])
      return json(account === 'owner-1' ? [{ id: 'private-memo',
        text: updates.privateMemoChanged || (updates.cardDrift && ++memoReads > 1) ? '已变更' : '本人的备忘' }] : [])
    }
    if (account && route === base + '/excerpts') {
      return json(account === 'owner-1' ?
        [{ message_id: 'removed-original', role: 'assistant', text: '已保存的摘录' }] : [])
    }
    if (account === 'owner-1' && route === base + '/excerpts/removed-original') {
      return json({ message_id: 'removed-original', role: 'assistant', text: '已保存的摘录' })
    }
    if (account === 'owner-1' && route === base + '/documents') {
      if (updates.privateMirrorCopy) updates.mirrorCopy = updates.privateMirrorCopy
      return json([{ path: 'C:/evidence.txt', kind: 'file', name: updates.privateDocumentChanged ? '新名称' : '旧名称' }])
    }
    if (route === base + '/settings') {
      if (updates.settingsMissing) return res.writeHead(404).end()
      return json({ settings: { model: 'old-model', effort: ++settingsReads > 1 && updates.settingsChanged ? 'high' : 'low',
        ...(updates.savedPermission ? { permission_mode: updates.savedPermission } : {}) } })
    }
    if (updates.exportOtherSettings && [branch, archive].some(ref =>
      route === `/chat/${ref.ai}/sessions/${ref.id}/settings`)) return json({ settings: {} })
    if (route === '/sessions/history') {
      const row = { ...archive, name: '历史会话', cwd: '', updated_at: now - 100, status: 'closed' }
      if (updates.completeCensus && updates.lateArchive && catalogReads > 0 && url.searchParams.get('offset') === '0') {
        return json({ items: [row], has_more: true })
      }
      if (updates.completeCensus && updates.lateArchive && Number(url.searchParams.get('offset')) > 0) {
        return json({ items: [{ ...row, id: 'late-archive' }], has_more: false })
      }
      if (updates.archivePages && url.searchParams.get('offset') === '0') {
        return json({ items: [{ ...row, id: 'unselected-archive' }], has_more: true })
      }
      if (updates.archivePages && Number(url.searchParams.get('offset')) > 0 && ++laterArchiveReads > 1 && updates.archiveChanged) {
        row.updated_at++
      }
      return json({ items: updates.batch ? [row] : [], has_more: false })
    }
    if (route === '/feedback/categories') {
      categoryReads++
      return json([{ key: 'custom-old', label: updates.categoriesChanged && categoryReads > 1 ? '变更' : '旧版自定义类别',
        description: '历史反馈使用', archived: true, sort: 3, created_at: now - 50, updated_at: now }])
    }
    if (route === '/favorites') {
      const ai = url.searchParams.get('ai'), id = url.searchParams.get('session_id')
      if (id === branch.id && ai === branch.ai) return json(['old-question'])
      const selected = id === target.id && ai === target.ai
      if (selected) favoriteReads++
      const items = selected && !updates.draft ? [{ message_id: updates.favoritesOrphan ? 'absent' : 'old-question', role: 'user',
        created_at: updates.favoritesChanged && favoriteReads > 1 ? now + 1 : now }] : []
      return json({ ai, session_id: updates.favoritesScope ? archive.id : id, items, next_offset: null })
    }
    if (route === '/feedback' || route === '/feedback/export') {
      const ai = url.searchParams.get('ai'), id = url.searchParams.get('session_id')
      const ref = [target, branch, archive].find(item => item.id === id && item.ai === ai)
      if (!ref) { res.writeHead(400).end(); return }
      if (updates.draft && ref === target) {
        if (route === '/feedback') return json({ total: 0, items: [] })
        return res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end()
      }
      if (route === '/feedback') return json({ total: ref === archive ? 0 : 2, items: [] })
      const reads = (feedbackReads.get(ref.id) ?? 0) + 1
      feedbackReads.set(ref.id, reads)
      const ordinary = { id: 'a'.repeat(32), ai, session_id: updates.feedbackScope ? archive.id : ref.id,
        message_id: updates.feedbackOrphan ? 'absent' : 'old-question', role: updates.feedbackRole ? 'assistant' : 'user',
        remark: updates.feedbackChanged && reads > 1 ? '已修改' : ref === target ? '父项评论' : '子项评论',
        tag: '观察,中文', created_at: now + 0.125, updated_at: now + 0.5,
        comment_type: '', feedback_scope: '', snapshot: { text: '旧反馈保存时的正文' } }
      const rows = ref === archive ? [] : [ordinary, { ...ordinary, id: 'b'.repeat(32),
        remark: '个人偏好说明', comment_type: 'issue', feedback_scope: 'personal',
        categories: ['custom-old'], category_labels: ['旧版自定义类别'], comment: '现有问题',
        expected: '期望修复', derived: ['skill:old'] }]
      if (updates.feedbackDuplicate) rows.push(ordinary)
      if (updates.feedbackIncomplete) rows.pop()
      if (reads > 1) rows.reverse()
      return res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        .end(rows.map(row => JSON.stringify(row) + '\n').join(''))
    }
    if (route === '/sessions/folders/source/permissions') {
      if (updates.aclDenied) { res.writeHead(403).end(); return }
      aclReads++
      if (updates.aclMode) return json({ id: 'source', owner: 'owner-1',
        permissions: { manage: [], edit: [], read: [] }, configured: updates.aclMode === 'empty',
        ...(updates.aclMode === 'default' ? { default_audience: 'codeyun' } : {}),
      })
      return json({ id: 'source', owner: 'owner-1', ...(updates.stoppedUnpaused ? { configured: true } : {}), permissions: {
        manage: ['owner-1'], edit: updates.aclChanged && aclReads > 1 ? ['other-9'] : ['editor-2'], read: ['reader-3'],
      } })
    }
    if (route === '/sessions/folders/empty/permissions') {
      return json({ id: 'empty', owner: '', configured: true, permissions: { manage: [], edit: [], read: [] } })
    }
    const frozenQueue = updates.stoppedQueues[route.split('/').at(-1)!]
    if (frozenQueue && route.startsWith('/outbox/')) return json({ migration: 3, ...frozenQueue })
    if (updates.stoppedUnpaused && route === `/outbox/${target.ai}/${target.id}`) {
      return json({ migration: 3, manual_paused: false, items: [unpausedItem] })
    }
    if (updates.stoppedUnpaused && route === `/outbox/${archive.ai}/${archive.id}`) {
      return json({ migration: 3, manual_paused: true, operator_paused: false, items: [] })
    }
    if (route.startsWith('/outbox/') && updates.completeCensus) return json({ manual_paused: false, items: [] })
    for (const extra of [branch, archive]) {
      const suffix = `${extra.ai}/${extra.id}`
      if (route === `/outbox/${suffix}`) return json({ items: [] })
      if (route === `/chat/${extra.ai}/sessions/${extra.id}/messages`) return json({ start: 0, total: 1,
        items: [{ mid: 'old-question', kind: 'user', ts: now - 2, text: extra.id }] })
    }
    if (route === `/outbox/codex/${target.id}`) {
      if (updates.planner) return json({ migration: 3, items: [], manual_paused: true, autoplan: true,
        ...(updates.plannerMissing ? {} : { autoplan_settings: { model: 'fixture-planner', effort: 'high', resource: updates.plannerResource } }) })
      if (updates.draft) return json({ migration: 3, items: [], manual_paused: false })
      if (!updates.sealedOutbox) return json({ items: updates.queued ? [{ id: 'pending', state: 'pending' }] : [] })
      const common = { ai: target.ai, session_id: target.id, channel: 'chat', attachments: [], comments: [],
        state: 'pending', text: '', created_at: now, options: {} }
      const view = { migration: 3, manual_paused: !updates.outboxUnpaused, failed_turn: true, turn_status: 'failed',
        checkpoint: { run_id: 'old-run', native_session_id: target.id, outbox_id: 'waiting', status: 'failed', started_at: now - 9,
          delivered: true, handoffs: 2, prompt: '原始请求不应重发', options: { model: 'fixture-model' },
          attachments: [{ path: 'C:/uploads/outbox.txt', name: '续流证据.txt', size: textFile.length, media_type: 'text/plain' }] },
        auto_recovery: { pending: false, attempts: 5, retry_at: now + 60 }, settings: { model: 'fixture-model' },
        items: [{ ...common, id: 'waiting', kind: 'message', text: '排队正文', state: 'uncertain', not_before: now + 120,
          attachments: [{ path: 'C:/uploads/outbox.txt', name: '队列证据.txt', size: textFile.length, media_type: 'text/plain' }],
          comments: [{ id: 'q-feedback', outbox_id: 'waiting', ai: target.ai, session_id: target.id, remark: '保留批注', tag: '复核', created_at: now }],
          request_id: 'old-request', options: { recovery_of: 'old-turn' } },
        { ...common, id: 'pause-source', kind: 'pause', control: { resume_at: now + 180 } },
        { ...common, id: 'model-source', kind: 'model', control: { resource: 'source-provider', effort: 'low' } },
        { ...common, id: 'completed', kind: 'message', state: 'sent' }] }
      if (!updates.oldDeliveryApi) return json(view)
      const { migration, checkpoint, ...live } = view
      return json({ ...live, plan: updates.livePlan ? { state: updates.livePlan } : null,
        items: live.items.map(({ options, ...row }) => row) })
    }
    if (route === `/outbox/codex/${target.id}/migration-receipts`) {
      if (updates.oldDeliveryApi) return res.writeHead(405).end()
      const source = url.searchParams.get('source')
      if (updates.draft) return json({ ...target, session_id: target.id, source, next_after: null,
        items: updates.draftHasReceipt && source === 'chat' ? [{ id: 'received', request_id: null, delivered: true }] : [] })
      const items = (source === 'chat' ? ['legacy-chat-removed'] : ['completed', 'model-source', 'pause-source', 'waiting'])
        .map(id => ({ id, request_id: id === 'waiting' ? 'original-request' : null, delivered: id === 'completed' ? true : null }))
      return json({ ...target, session_id: target.id, source, items, next_after: null })
    }
    if (route === base + '/migration-history' && updates.longHistoryStream) {
      const limit = Number(url.searchParams.get('limit'))
      streamLimits.push(limit)
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      for (let end = 4001; end > 0;) {
        const page = longPage(end, limit)
        if (page.start === 0 && updates.longHistoryStream === 'truncated-review' && streamLimits.length > 1) break
        const prefixToolSha256 = updates.longHistoryStream === 'tool-proof-drift' && streamLimits.length > 1
          ? 'b'.repeat(64) : 'a'.repeat(64)
        const toolProof = !page.start && url.searchParams.get('tool_outputs') === 'true'
          ? { toolOutputs: true, prefixToolSha256 } : {}
        res.write(JSON.stringify({ limit, page, ...toolProof }) + '\n')
        end = page.start
      }
      return res.end()
    }
    if (route === base + '/messages') {
      if (updates.historyUnavailable > 0) {
        updates.historyUnavailable--
        return res.writeHead(503).end()
      }
      if (updates.draft) {
        if (updates.draftStarts && ++newestReads > 1) return json({ items: [], start: 0, total: 0 })
        return res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: '会话不存在' }))
      }
      const cursor = url.searchParams.get('before')
      if (updates.agentHistory === 'tools-only') return json({ start: 0, total: 1, items: [
        { kind: 'subagent', agent_id: 'agent-1', status: 'completed', label: '审阅' },
      ] })
      if (updates.agentHistory) return cursor === '2'
        ? json({ start: 0, total: 4, items: [
          { kind: 'user', mid: 'agent-question', text: '核对来源', ts: now },
          { kind: 'subagent', agent_id: 'agent-1', status: 'running', label: '审阅', model: 'fixture-model' },
        ] })
        : json({ start: 2, total: 4, items: [
          { kind: 'subagent', agent_id: 'agent-1', status: 'completed', summary: '审阅完成' },
          { kind: 'text', mid: 'agent-answer', text: '合并结果', ts: now + 1 },
        ] })
      if (updates.longHistory) {
        const limit = Number(url.searchParams.get('limit'))
        historyLimits.push(limit)
        if (!cursor && updates.rejectWideHistoryHead && limit > 500) return res.writeHead(413).end()
        return json(longPage(cursor ? Number(cursor) : 4001, limit))
      }
      if (cursor === null && newestReads && updates.disconnectHistoryReview) {
        updates.disconnectHistoryReview()
        res.destroy()
        return
      }
      if (cursor === String(stride)) return json({ start: updates.gap ? 1 : 0, total: updates.toolHistory ? 4 : 2, items: [
        { mid: 'old-question', kind: 'user', ts: now - 10, text: '旧原生线程' },
        ...(updates.toolHistory ? [{ kind: 'tool', id: 'same-tool', name: '旧线程工具' },
          { kind: 'tool_result', tool_use_id: 'same-tool', content: '完成' }] : []),
        { mid: 'old-reply', kind: 'text', ts: now - 9, text: '早期答复' },
      ] })
      if (updates.toolHistory && cursor === String(stride + 3)) return json({ start: stride, total: stride + 6, items: [
        user, { kind: 'image', src: '', ts: now }, { kind: 'tool', id: 'same-tool', name: '当前工具', input: { query: '历史' } },
      ] })
      if (updates.toolHistory) return json({ start: stride + 3, total: stride + 6, items: [
        { kind: 'user', mid: 'follow-up', text: '工具执行时的补充', ts: now },
        { kind: 'tool_result', tool_use_id: 'same-tool', is_error: true, content: '失败📎', truncated: 21 },
        { mid: 'later-reply', kind: 'text', text: '最新答复', ts: now + 1 },
      ] })
      newestReads++
      return json({ start: stride, total: stride + 4, active_run: updates.active ? { run_id: 'active', done: false } : null, items: [
        user, { kind: 'image', src: '', ts: now }, { kind: 'tool_result', content: updates.omittedTraceChanged ? 'changed trace' : 'omitted trace', ts: now },
        { mid: 'later-reply', kind: 'text', ts: now + 1, text: updates.changed && newestReads > 1 ? '写入期间改动' : '最新答复',
          model: 'fixture-model', tokens: { input: 71, output: 19 } },
      ] })
    }
    if (route === base + `/items/${stride}`) return json(user)
    if (updates.toolHistory && route === base + `/items/${stride + 4}`) {
      const suffix = updates.toolBodyChanged && ++toolBodyReads > 1 ? 'y' : 'x'
      return json({ kind: 'tool_result', tool_use_id: 'same-tool', is_error: true, content: '失败📎' + suffix.repeat(18) })
    }
    if (route === base + `/items/${stride + 1}/image` && !updates.missing) return res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
    if (route === '/chat/uploads/file' && url.searchParams.get('path') === 'C:/uploads/a.txt') {
      historicalFileReads++
      const bytes = updates.historyFileChanged && historicalFileReads > 1 ? Buffer.alloc(textFile.length, 90) : textFile
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end(updates.corrupt ? 'short' : bytes)
    }
    if (route === '/chat/uploads/file' && url.searchParams.get('path') === 'C:/uploads/outbox.txt') {
      queuedFileReads++
      return res.writeHead(200, { 'Content-Type': 'text/plain' })
        .end(updates.outboxFileChanged && queuedFileReads > 1 ? Buffer.alloc(textFile.length, 90) : textFile)
    }
    res.writeHead(404).end()
  })
  return { server, updates, requests, historyLimits, streamLimits }
}

async function withFixture(run: (origin: string, harness: ReturnType<typeof fixture>) => Promise<void>) {
  const harness = fixture()
  harness.server.listen(0, '127.0.0.1')
  await once(harness.server, 'listening')
  const address = harness.server.address()
  assert.ok(address && typeof address !== 'string')
  try { await run(`http://127.0.0.1:${address.port}`, harness) }
  finally { harness.server.closeAllConnections(); await new Promise<void>(done => harness.server.close(() => done())) }
}

test('legacy history preserves tool details across pages and keeps repeated native IDs separate', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-history-activity-'))
  await withFixture(async (origin, harness) => {
    harness.updates.toolHistory = true
    const cases = [
      ['single', (dir: string) => stageLegacyHistory(origin, token, target, dir)],
      ['batch', (dir: string) => stageLegacyBatch(origin, token, [target], dir)],
    ] as const
    for (const [name, stage] of cases) {
      const destination = join(root.path, name)
      await stage(destination)
      assert.equal((await verifyLegacyHistory(destination)).verified, true)
      const repo = new Repository(join(destination, 'preview.sqlite'), false, true)
      try {
        const messages = repo.conversation(target).messages
        const rows = messages.flatMap(message => message.activity ?? [])
        assert.equal(rows.length, 2)
        assert.notEqual(rows[0]!.id, rows[1]!.id)
        assert.deepEqual(rows.map(({ name, status, input, output }) => ({ name, status, input,
          output: output && { text: output.text, length: output.length } })), [
          { name: '旧线程工具', status: 'completed', input: undefined, output: { text: '完成', length: 2 } },
          { name: '当前工具', status: 'failed', input: { text: '{\n  "query": "历史"\n}', length: 19 },
            output: { text: '失败📎', length: 21 } },
        ])
        assert.equal(messages.find(message => message.activity?.some(row => row.name === '当前工具'))?.text, '新原生线程')
        const full = rows[1]!.output!.full!
        assert.equal(full.type, 'application/gzip')
        assert.equal(gunzipSync(repo.attachment(full.id)!.bytes).toString(), '失败📎' + 'x'.repeat(18))
        assert.equal(messages.some(message => message.attachments?.some(attachment => attachment.id === full.id)), false)
      } finally { repo.close() }
    }
  })
  await withFixture(async (origin, harness) => {
    harness.updates.toolHistory = harness.updates.toolBodyChanged = true
    await assert.rejects(stageLegacyHistory(origin, token, target, join(root.path, 'changed-body')), /迁移期间变化/)
  })
})

test('legacy migration preserves independent agent states across source pages', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-agent-history-'))
  const destination = join(scratch.path, 'candidate')
  await withFixture(async (origin, harness) => {
    harness.updates.agentHistory = true
    harness.updates.completeCensus = true
    const agents = [{ id: 'agent-1', label: '审阅', model: 'fixture-model', status: 'completed', summary: '审阅完成' }]
    const repairs = await captureLegacyAgentRepair(origin, token, 'migration-admin', [target])
    assert.deepEqual(JSON.parse(JSON.stringify(repairs[0]?.agents)), agents)
    assert.deepEqual(repairs[0]?.messages.map(row => row.id), ['agent-question', 'agent-answer'])
    await assert.rejects(captureLegacyAgentRepair(origin, token, 'another-owner', [target]), { status: 403 })
    await stageLegacyHistory(origin, token, target, destination)
    const readonly = new Repository(join(destination, 'preview.sqlite'), false, true)
    try {
      const view = readonly.conversation(target)
      assert.deepEqual(view.messages.map(row => row.id), ['agent-question', 'agent-answer'])
      assert.deepEqual(JSON.parse(JSON.stringify(view.agents)), agents)
    } finally { readonly.close() }
    const backup = await backupWorkspace('demo', destination, join(scratch.path, 'backup'))
    assert.equal(backup.counts.legacy_session_agents, 1)

    harness.updates.queued = true
    assert.equal((await captureLegacyAgentRepair(origin, token, 'migration-admin', [target]))[0]?.agents[0]?.status, 'completed')
    harness.updates.agentHistory = 'tools-only'
    await assert.rejects(captureLegacyAgentRepair(origin, token, 'migration-admin', [target]), /缺少匹配的原转录摘要/)
    const rawHistorySha256 = createHash('sha256').update('["subagent",null,null]\n').digest('hex')
    const [toolOnly] = await captureLegacyAgentRepair(origin, token, 'migration-admin', [{ ...target, rawHistorySha256 }])
    assert.equal(toolOnly?.sealedToolHistory, true)
    assert.deepEqual(toolOnly?.messages, [])
  })
})

test('stopped Claude history confirms background agents without including shell notices', () => {
  const evidence = new LegacyAgentEvidence(true)
  evidence.addPage([
    { kind: 'subagent', agent_id: 'tool-agent', status: 'failed', summary: '读取失败', requires_agent_tool: true },
    { kind: 'subagent', agent_id: 'tool-shell', status: 'completed', requires_agent_tool: true },
  ])
  evidence.addPage([
    { kind: 'tool', id: 'tool-agent', name: 'Agent', input: { description: '审阅', prompt: '检查原文', model: 'fixture-model', run_in_background: true } },
    { kind: 'tool_result', tool_use_id: 'tool-agent', content: '<status>async_launched</status>' },
    { kind: 'tool', id: 'tool-shell', name: 'Bash', input: { command: 'fixture-only' } },
  ])
  assert.deepEqual(evidence.read(), [{ id: 'tool-agent', label: '审阅', task: '检查原文', model: 'fixture-model',
    status: 'failed', summary: '读取失败' }])
})

test('legacy candidate preserves chained pages, message identifiers, usage, and original attachment bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-legacy-stage-'))
  const candidate = join(root, 'candidate')
  const database = join(candidate, 'preview.sqlite')
  const manifest = join(candidate, 'legacy-history.json')
  try {
    await withFixture(async (origin, harness) => {
      harness.updates.savedPermission = 'read-only'
      harness.updates.historyUnavailable = 1
      const result = await execute(process.execPath, [cli, 'stage-legacy-history', target.ai, target.id, candidate], {
        windowsHide: true, env: { ...process.env, LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: token },
      })
      assert.deepEqual(JSON.parse(result.stdout), {
        mode: 'recovery', session: target, messages: 4, attachments: 2, sourceRecords: 6, skippedKinds: ['tool_result'],
      })
      assert.ok(harness.requests.every(request => request.startsWith('GET ')))
      assert.equal(harness.updates.historyUnavailable, 0)
      assert.deepEqual(await verifyLegacyHistory(candidate), { verified: true, messages: 4, attachments: 2 })
      assert.throws(() => new Repository(database), /只允许用恢复预览/)
      assert.throws(() => new Repository(database, false, false, true, true), /只允许用恢复预览/)
      const repo = new Repository(database, false, true)
      try {
        const conversation = repo.conversation(target)
        assert.equal(conversation.session.cwd, session.cwd)
        assert.equal(conversation.session.model, 'old-model')
        assert.equal(conversation.session.effort, 'low')
        assert.equal(conversation.session.legacyPermissionMode, 'read-only')
        assert.deepEqual(conversation.queue, [])
        assert.deepEqual(conversation.messages.map(item => [item.id, item.text]), [
          ['old-question', '旧原生线程'], ['old-reply', '早期答复'],
          ['later-question', '新原生线程'], ['later-reply', '最新答复'],
        ])
        assert.deepEqual(conversation.messages[3]?.usage, { input: 71, output: 19 })
        const files = conversation.messages[2]!.attachments!
        assert.equal(files[0]?.name, '证据.txt')
        assert.deepEqual(Buffer.from(repo.attachment(files[0]!.id)!.bytes), textFile)
        assert.deepEqual(Buffer.from(repo.attachment(files[1]!.id)!.bytes), png)
      } finally { repo.close() }
      const review = JSON.parse(readFileSync(manifest, 'utf8'))
      assert.equal(review.sourceFolder.name, '旧分组')
      writeFileSync(manifest, JSON.stringify({ ...review, source: { ...review.source, legacyPermissionMode: undefined } }))
      await assert.rejects(verifyLegacyHistory(candidate), /运行权限与数据库不一致/)
      writeFileSync(manifest, JSON.stringify(review))
      assert.strictEqual(typeof review.historySha256, 'string')
      assert.ok(review.attachments.every((item: { sha256: string }) => /^[\da-f]{64}$/.test(item.sha256)))
      assert.equal(JSON.stringify(review).includes(token), false)
      await assert.rejects(stageLegacyHistory(origin, token, target, candidate), /EEXIST/)
      appendFileSync(database, 'tampered')
      await assert.rejects(verifyLegacyHistory(candidate), /SHA-256/)
    })
  } finally {
    for (const file of [manifest, database, database + '-wal', database + '-shm']) if (existsSync(file)) unlinkSync(file)
    if (existsSync(candidate)) rmdirSync(candidate)
    rmdirSync(root)
  }
})

test('migration fails closed on busy, incomplete, unreadable or changing sources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-no-stage-'))
  const candidate = join(root, 'candidate')
  try {
    const cases = { active: /未稳定/, queued: /待投递/, corrupt: /大小/, missing: /图片不可用/, gap: /分页有缺口/,
      changed: /历史在迁移期间变化/, historyFileChanged: /历史附件在迁移期间变化/ } as const
    for (const [flag, expected] of Object.entries(cases)) await withFixture(async (origin, harness) => {
      harness.updates[flag as keyof typeof cases] = true
      await assert.rejects(stageLegacyHistory(origin, token, target, candidate), expected)
      assert.equal(existsSync(candidate), false)
    })
  } finally { rmdirSync(root) }
})

test('batch CLI seals directory order, archive membership, ACL evidence, and overlapping legacy IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-batch-stage-'))
  const selection = join(root, 'selection.json')
  const candidate = join(root, 'candidate')
  const database = join(candidate, 'preview.sqlite')
  const manifest = join(candidate, 'legacy-history.json')
  writeFileSync(selection, '\uFEFF' + JSON.stringify([branch, archive, target]), 'utf8')
  try {
    await withFixture(async (origin, harness) => {
      harness.updates.batch = true
      harness.updates.archivePages = true
      const result = await execute(process.execPath, [cli, 'stage-legacy-batch', selection, candidate], {
        windowsHide: true, env: { ...process.env, LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: token },
      })
      assert.deepEqual(JSON.parse(result.stdout), { mode: 'recovery', sessions: 3, messages: 6, attachments: 2, sourceRecords: 8, comments: 4, favorites: 2 })
      assert.ok(harness.requests.every(request => request.startsWith('GET ')))
      assert.deepEqual(await verifyLegacyHistory(candidate), { verified: true, sessions: 3, messages: 6, attachments: 2, comments: 4, favorites: 2 })
      assert.throws(() => new Repository(database), /只允许用恢复预览/)
      const repo = new Repository(database, false, true)
      try {
        const listing = repo.overview()
        assert.deepEqual(repo.feedbackTaxonomy().categories, [{ key: 'custom-old', label: '旧版自定义类别',
          description: '历史反馈使用', archived: true, rank: 3, createdAt: (now - 50) * 1000, updatedAt: now * 1000 }])
        assert.equal(repo.feedbackTaxonomy().categoriesWritable, false)
        assert.deepEqual(listing.folders.map(folder => folder.id), ['source', 'history'])
        assert.equal(listing.folders[0]?.cwd, session.cwd)
        assert.equal(listing.folders[0]?.effort, 'medium')
        assert.equal(listing.folders[0]?.preferredHarness, 'codex')
        assert.equal(listing.folders[0]?.displayLimit, 7)
        assert.deepEqual(listing.folders[0]?.runtimeDefaults, { 'claude-code': { model: 'old-claude', effort: 'low' } })
        assert.deepEqual(listing.folders[0]?.supplierDefaults, {
          codex: { legacyResource: 'legacy-fixed' }, 'claude-code': { legacyResource: '' },
        })
        assert.deepEqual(listing.folders[0]?.permissionDefaults, { codex: 'danger-full-access', 'claude-code': 'bypassPermissions' })
        assert.deepEqual(listing.sessions.map(item => item.id), [target.id, branch.id, archive.id])
        assert.deepEqual(repo.conversation(branch).session.parent, target)
        assert.equal(repo.conversation(archive).session.archived, true)
        const copies = [target, branch, archive].map(ref => repo.legacyMessageId(ref, 'old-question'))
        assert.equal(new Set(copies).size, 3)
        for (const [index, ref] of [target, branch, archive].entries()) {
          assert.ok(copies[index])
          assert.equal(repo.conversation(ref).messages[0]!.id, copies[index])
        }
        const [main, sub] = [target, branch].map((ref, index) => {
          const { items } = repo.listComments(ref, copies[index]!)
          assert.equal(items.length, 2)
          const { id, ...comment } = items.find(item => !item.feedback)!
          assert.deepEqual(items.find(item => item.feedback)?.feedback, { rating: '', kind: 'issue', scope: 'personal',
            categories: ['custom-old'], categoryLabels: { 'custom-old': '旧版自定义类别' }, comment: '现有问题', expected: '期望修复', derived: ['skill:old'] })
          assert.deepEqual({ ...comment }, {
            remark: index === 0 ? '父项评论' : '子项评论', tag: '观察,中文', author: null, createdAt: now * 1000 + 125, hasSnapshot: true,
          })
          assert.equal(repo.feedbackSnapshot(ref, copies[index]!, id).text, '旧反馈保存时的正文')
          return id
        })
        assert.notEqual(main, sub)
        assert.deepEqual(repo.listComments(archive, copies[2]!).items, [])
        assert.deepEqual(repo.listCollection({ kind: 'favorite' }, 0).items.map(item => [item.session.id, item.message, item.at]),
          [[target.id, copies[0], now * 1000], [branch.id, copies[1], null]])
      } finally { repo.close() }
      const evidence = JSON.parse(readFileSync(manifest, 'utf8'))
      assert.equal(evidence.folders[0].source.sort, 'updated-desc')
      assert.deepEqual(evidence.folders[0].acl, { owner: 'owner-1', grants: { manage: ['owner-1'], edit: ['editor-2'], read: ['reader-3'] } })
      assert.equal(evidence.folders[1].acl, null)
      assert.equal(evidence.comments, 4)
      assert.equal(evidence.favorites, 2)
      assert.deepEqual(evidence.sessions.map(({ favorites }: { favorites: { undated: number } }) => favorites.undated), [0, 1, 0])
      assert.deepEqual(evidence.sessions.map(({ feedback }: { feedback: { records: number; comments: number } }) =>
        [feedback.records, feedback.comments]), [[2, 2], [2, 2], [0, 0]])
      assert.ok(!JSON.stringify(evidence).includes('旧反馈保存时的正文'))
      assert.ok(!JSON.stringify(evidence).includes(token))
      evidence.folders[0].acl.grants.manage = ['unexpected-id']
      writeFileSync(manifest, JSON.stringify(evidence), 'utf8')
      await assert.rejects(verifyLegacyHistory(candidate), /对账摘要/)
    })
  } finally {
    for (const file of [manifest, database, database + '-wal', database + '-shm', selection]) if (existsSync(file)) unlinkSync(file)
    if (existsSync(candidate)) rmdirSync(candidate)
    rmdirSync(root)
  }
})

test('batch staging refuses and reports simultaneous web and later archive changes', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-archive-drift-'))
  const candidate = join(root.path, 'candidate')
  await withFixture(async (origin, fixture) => {
    fixture.updates.batch = true
    fixture.updates.archivePages = true
    fixture.updates.archiveChanged = true
    fixture.updates.activeCatalogChanged = true
    await assert.rejects(stageLegacyBatch(origin, token, [archive, target], candidate), (error: Error) => {
      assert.match(error.message, /会话目录在迁移期间变化/)
      const details = (error.cause as Error).message
      assert.match(details, /2 项变化/)
      assert.ok(details.includes(`${target.ai}/${target.id} updatedAt`))
      assert.ok(details.includes(`${archive.ai}/${archive.id} updatedAt`))
      return true
    })
    assert.equal(existsSync(candidate), false)
  })
})

test('private snapshot identity stays separate from content and is checked on re-read', async () => {
  const firstCopy = 'a'.repeat(32)
  const privateScope = { format: 'lingnet-private-scope-v1', node_id: 'legacy-node', scopes: [] }
  assert.equal(parseLegacyPrivateScope(privateScope).copyId, undefined)
  assert.equal(parseLegacyPrivateScope({ ...privateScope, copy_id: firstCopy }).copyId, firstCopy)
  assert.throws(() => parseLegacyPrivateScope({ ...privateScope, copy_id: 'invalid' }), /迁移副本标识无效/)
  await withFixture(async origin => {
    const plan = [{ source: 'old-account', owner: 'target-account', sessions: [target] }]
    const env = { LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: token }
    let copyId: string | undefined
    const capture = () => captureLegacyPersonalCards(plan, [target], origin, env,
      async () => ({ groups: [], sha256: 'unchanged-content', copyId }), 'legacy-node', firstCopy)
    await assert.rejects(capture(), /私人卡片快照.*同一份迁移副本/)
    copyId = 'b'.repeat(32)
    await assert.rejects(capture(), /私人卡片快照.*同一份迁移副本/)
    copyId = firstCopy
    const observed = await capture()
    await observed.verify?.()
    copyId = 'b'.repeat(32)
    await assert.rejects(observed.verify!(), /私人卡片快照与首次读取.*同一份迁移副本/)
  })
})

test('migration reads large histories in wider pages and reuses a fallback page width during review', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-wide-history-'))
  for (const fallback of [false, true]) await withFixture(async (origin, harness) => {
    harness.updates.longHistory = true
    harness.updates.rejectWideHistoryHead = fallback
    const destination = join(root.path, fallback ? 'fallback' : 'wide')
    const staged = await stageLegacyBatch(origin, token, [target], destination)
    assert.equal(staged.sourceRecords, 4001)
    assert.equal(staged.messages, 4001)
    assert.deepEqual(harness.historyLimits, fallback ? [2000, 500, 2000, 2000, 2000, 2000, 500] : Array(6).fill(2000))
    assert.equal((await verifyLegacyHistory(destination)).messages, 4001)
  })
})

test('migration seals the complete history stream and rejects a missing last page or changed tool proof', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-streamed-history-'))
  const destination = join(root.path, 'candidate')
  await withFixture(async (origin, harness) => {
    harness.updates.longHistoryStream = 'truncated-review'
    await assert.rejects(stageLegacyBatch(origin, token, [target], destination), /迁移历史缺少末页/)
    assert.deepEqual(harness.streamLimits, [2000, 2000])
    assert.equal(existsSync(destination), false)
  })
  await withFixture(async (origin, harness) => {
    harness.updates.longHistoryStream = 'tool-proof-drift'
    await assert.rejects(stageLegacyBatch(origin, token, [target], destination), /旧版工具历史在迁移期间变化/)
    assert.deepEqual(harness.streamLimits, [2000, 2000])
    assert.equal(existsSync(destination), false)
  })
  await withFixture(async (origin, harness) => {
    harness.updates.longHistoryStream = 'complete'
    assert.equal((await stageLegacyBatch(origin, token, [target], destination)).sourceRecords, 4001)
    assert.deepEqual(harness.streamLimits, [2000, 2000])
    assert.equal(harness.requests.some(request => request.endsWith('/messages')), false)
    assert.equal((await verifyLegacyHistory(destination)).messages, 4001)
    const manifest = JSON.parse(readFileSync(join(destination, 'legacy-history.json'), 'utf8'))
    assert.equal(manifest.sessions[0]?.prefixToolSha256, 'a'.repeat(64))
  })
})

test('a disconnected mirror during history review leaves no candidate and the same destination can be retried', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-interrupted-history-'))
  const destination = join(root.path, 'candidate')
  await withFixture(async (origin, harness) => {
    let stagedBeforeDisconnect = false
    harness.updates.disconnectHistoryReview = () => {
      stagedBeforeDisconnect ||= existsSync(join(destination, 'candidate.tmp'))
    }
    await assert.rejects(stageLegacyBatch(origin, token, [target], destination), /旧版灵网读取失败/)
    assert.equal(stagedBeforeDisconnect, true)
    assert.equal(existsSync(destination), false)
  })
  await withFixture(async origin => {
    await stageLegacyBatch(origin, token, [target], destination)
    const verified = await verifyLegacyHistory(destination)
    assert.equal(verified.verified, true)
    assert.equal('sessions' in verified && verified.sessions, 1)
  })
})

test('complete directory sealing derives the full scope and rejects drift, missing selections and unbound runs', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-complete-directory-'))
  const candidate = join(root.path, 'candidate')
  let lateWrite = false
  let deliveryCopy: string | undefined
  const source: LegacyDeliverySource = (targets, node) => {
    const frames = [{ type: 'header', format: 'lingnet-session-delivery-v1', node_id: node,
      ...(deliveryCopy === undefined ? {} : { copy_id: deliveryCopy }) },
      ...targets.map(ref => ({ type: 'session', ...ref, view: { migration: 3, manual_paused: false,
        items: lateWrite && ref.id === target.id ? [{ id: 'late-queue', state: 'pending' }] : [] },
        receipts: { outbox: [], chat: [] } })), { type: 'end', sessions: targets.length }]
    return readLegacyDeliveryStream(new Response(frames.map(frame => JSON.stringify(frame) + '\n').join('')).body!, targets, node)
  }
  const options = { completeDirectory: true, includeAllFolders: true, includeOutbox: true, deliverySource: source }
  const targets = [archive, target, branch]
  await assert.rejects(execute(process.execPath, [cli, 'stage-legacy-directory', candidate]), /需要同时指定.*delivery-python.*delivery-data/)
  await assert.rejects(stageLegacyBatch('', token, undefined, candidate), /仅适用于全量目录封存/)
  for (const change of ['selection', 'restrictedViewer', 'lateArchive', 'lateUnboundRun'] as const) await withFixture(async (origin, fixture) => {
    Object.assign(fixture.updates, { batch: true, completeCensus: true, emptyFolder: true })
    if (change !== 'selection') fixture.updates[change] = true
    const selection = change === 'selection' ? [target, { ...target, id: 'foreign' }] : undefined
    await assert.rejects(stageLegacyBatch(origin, token, selection, candidate, options), (error: Error) => {
      if (change === 'selection') assert.match(error.message, /遗漏 2 条，目录外 1 条/)
      else if (change === 'restrictedViewer') assert.match(error.message, /要求旧版超管身份/)
      else if (change === 'lateUnboundRun') assert.match(error.message, /未分配会话的运行任务/)
      else assert.match((error.cause as Error).message, /claude-code\/late-archive 新进入目录/)
      return true
    })
    assert.equal(existsSync(candidate), false)
    if (change === 'selection' || change === 'restrictedViewer') {
      assert.equal(fixture.requests.some(request => request.endsWith('/messages')), false)
    }
  })
  await withFixture(async (origin, fixture) => {
    Object.assign(fixture.updates, { batch: true, completeCensus: true, emptyFolder: true })
    const result = await stageLegacyBatch(origin, token, undefined, candidate, options)
    assert.equal(result.completeDirectory, true)
    const verified = await execute(process.execPath, [cli, 'verify-legacy-history', candidate])
    assert.equal(JSON.parse(verified.stdout).completeDirectory, true)
    assert.equal(JSON.parse(verified.stdout).sessions, targets.length)
    const manifest = JSON.parse(readFileSync(join(candidate, 'legacy-history.json'), 'utf8'))
    const folderProof = join(root.path, 'folder-repair.json')
    assert.equal((await stageLegacyFolderRepair(candidate, origin, token, folderProof)).folders, 0)
    assert.deepEqual((await readLegacyFolderRepair(folderProof)).folders, [])
    fixture.updates.displayLimit = 20
    await assert.rejects(stageLegacyFolderRepair(candidate, origin, token), /旧版节点或分组基线/)
    fixture.updates.displayLimit = 7
    assert.deepEqual(manifest.sessions.map(({ source }: { source: { id: string } }) => source.id).sort(),
      targets.map(({ id }) => id).sort())

    const acl = join(root.path, 'acl')
    const native = join(root.path, 'native')
    const mapping = join(root.path, 'mapping.json')
    const partial = join(root.path, 'partial')
    const otherAcl = join(root.path, 'other-acl')
    const remappedAcl = join(root.path, 'remapped-acl')
    const host = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
    const accounts = ['owner-1', 'editor-2', 'reader-3'].map(source => ({ source, target: 'new-' + source }))
    writeFileSync(mapping, JSON.stringify({ target: host, accounts, superuserOnly: ['history'] }))
    await execute(process.execPath, [cli, 'stage-legacy-acl', candidate, mapping, acl])
    await execute(process.execPath, [cli, 'stage-legacy-hosted-takeover', acl, native, '--source-stopped'])
    const verifyTakeover = (...args: string[]) => execute(process.execPath, [cli, 'verify-legacy-hosted-takeover', native, ...args])
    assert.equal(JSON.parse((await verifyTakeover()).stdout).completeDirectory, undefined)
    assert.deepEqual(JSON.parse((await verifyTakeover('--complete-baseline', acl, candidate)).stdout),
      { verified: true, issuer: 'codeyun', sessions: 3, held: 0, reservations: 0, completeDirectory: true, sourceNode: 'legacy-node',
        entrySamples: [keyOf(target), keyOf(archive)] })
    const stoppedBaseline = { acl, batch: candidate, stoppedDelivery: source }
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(native, stoppedBaseline), { stoppedDeliveryMatches: true })
    const mirror = { origin, token }
    await assert.rejects(verifyLegacyHostedTakeover(native, { acl, batch: candidate, stoppedSource: mirror }), /需要对应的旧版只读投递快照/)
    const mirrorBaseline = { ...stoppedBaseline, stoppedSource: mirror }
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /禁止派发标识/)
    fixture.updates.mirror = 'online-preview'
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /在线预演镜像不能用于停写验封/)
    fixture.updates.mirror = 'stopped-copy'
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /同一份迁移副本/)
    deliveryCopy = 'invalid'
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /迁移副本标识无效/)
    deliveryCopy = 'a'.repeat(32)
    fixture.updates.mirrorCopy = 'b'.repeat(32)
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /同一份迁移副本/)
    fixture.updates.mirrorCopy = deliveryCopy
    fixture.updates.nextMirrorCopy = 'c'.repeat(32)
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /同一份迁移副本/)
    fixture.updates.nextMirrorCopy = ''
    fixture.updates.mirrorCopy = deliveryCopy
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(native, mirrorBaseline), { stoppedDeliveryMatches: true, stoppedSourceMatches: true })
    fixture.updates.displayLimit = 20
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /会话或分组目录与封存不一致/)
    fixture.updates.displayLimit = 7
    fixture.updates.goals = true
    const goalState = { threadId: target.id, status: 'active', objective: '保留已有进度', tokenBudget: 7000,
      tokensUsed: 3141, timeUsedSeconds: 234, createdAt: now - 1000, updatedAt: now }
    const codexHome = join(root.path, 'isolated-codex')
    mkdirSync(codexHome)
    const codexFixture = join(root.path, 'codex.mjs')
    writeFileSync(codexFixture, `import assert from 'node:assert/strict'
import {createInterface} from 'node:readline'
const goal = ${JSON.stringify(goalState)}
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line)
  if (method === 'initialized') continue
  assert.ok(['initialize','thread/read','thread/goal/get'].includes(method))
  let result = {}
  if (method === 'thread/read') {
    assert.equal(params.includeTurns,false)
    assert.equal(params.threadId,goal.threadId)
    result = {thread:{id:params.threadId}}
  } else if (method === 'thread/goal/get') {
    assert.equal(params.threadId,goal.threadId)
    result = {goal}
  }
  process.stdout.write(JSON.stringify({id,result})+'\\n')
}`)
    const goalCandidate = join(root.path, 'goal-candidate')
    let terminalState = 'sent'
    const terminals: LegacyTerminalSource = (node, copyId) => {
      const terminal = { id: 'terminal-message', request_id: 'terminal-request', ai: 'claude-code', channel: 'terminal',
        session_id: 'detached-terminal', text: '终端原内容', state: terminalState, kind: 'message', attachments: [], options: {},
        control: {}, steer: false, editing: false, record_offset: 42, sent_at: 1000 }
      const frames = [{ type: 'header', format: 'lingnet-terminal-outbox-v1', node, copyId },
        { type: 'item', row: terminal, paused: true, images: [], comments: [],
          receipt: { ...terminal, session_id: 'previous-terminal' }, delivery: { status: 'done', fingerprint: 'a'.repeat(64) } },
        { type: 'end', items: 1 }]
      return readLegacyTerminalStream(new Response(frames.map(frame => JSON.stringify(frame) + '\n').join('')).body!, node, copyId)
    }
    const goalSource = { batch: candidate, legacyDir: candidate, origin, token, stoppedDelivery: source, terminals }
    const claudeHome = join(root.path, 'isolated-claude')
    mkdirSync(claudeHome)
    const goalSettings = { LINGNET_CODEX_HOME: codexHome, LINGNET_CODEX_EXECUTABLE: codexFixture, LINGNET_CLAUDE_HOME: claudeHome }
    const originalDirectory = join(candidate, 'runner-home', '.codex', 'archived_sessions')
    mkdirSync(originalDirectory, { recursive: true })
    const sourceRollout = join(originalDirectory, `rollout-2026-11-28T00-00-00-${branch.id}.jsonl.zst`)
    writeFileSync(sourceRollout, zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id: branch.id } }) + '\n')))
    const claudeProject = join(candidate, 'runner-home', '.claude', 'projects', 'isolated-project')
    mkdirSync(claudeProject, { recursive: true })
    writeFileSync(join(claudeProject, archive.id + '.jsonl'), JSON.stringify({
      type: 'user', uuid: '00000000-0000-4000-8000-000000000133', sessionId: archive.id,
      message: { role: 'user', content: 'Claude 旧轮' },
    }) + '\n')
    fixture.updates.goalTokens++
    await assert.rejects(stageLegacyHostedTakeover(acl, goalCandidate, true, [], goalSettings, undefined, goalSource),
      /目标快照与一代状态不一致/)
    assert.equal(existsSync(goalCandidate), false)
    fixture.updates.goalTokens--
    const goalStart = Date.now()
    const goalStage = await stageLegacyHostedTakeover(acl, goalCandidate, true, [], goalSettings, undefined, goalSource)
    assert.equal(goalStage.goals?.count, 1)
    assert.equal(goalStage.goals?.maintenanceBindings, 1)
    assert.partialDeepStrictEqual(goalStage.threads, { bound: 2, deferred: 2, unverified: 0 })
    assert.partialDeepStrictEqual(goalStage.terminalOutbox, { items: 1, waitingReview: 1 })
    const terminalBaseline = { ...mirrorBaseline, stoppedTerminals: terminals }
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(goalCandidate, terminalBaseline),
      { goals: goalStage.goals, threads: goalStage.threads, terminalOutbox: goalStage.terminalOutbox, stoppedTerminalOutboxMatches: true })
    terminalState = 'uncertain'
    await assert.rejects(verifyLegacyHostedTakeover(goalCandidate, terminalBaseline), /旧版终端队列与候选不一致/)
    terminalState = 'sent'
    const scoped = await execute(process.execPath, [cli, 'verify-legacy-hosted-takeover', goalCandidate, '--workspace-scope'])
    const workspace = JSON.parse(scoped.stdout)
    assert.match(workspace.workspace, /^[a-f\d]{64}$/)
    assert.partialDeepStrictEqual(workspace, { verified: true, goals: goalStage.goals, threads: goalStage.threads })
    await assert.rejects(activateLegacyHostedTakeover(goalCandidate, host), /必须复核原生目标/)
    await assert.rejects(activateLegacyHostedTakeover(goalCandidate, host, async () => {}), /必须复核原生历史/)
    await activateLegacyHostedTakeover(goalCandidate, host, async proof => {
      assert.deepEqual(proof.goal, goalState)
      assert.equal(proof.cadenceMs, 45_500)
    }, verifyHostedThread)
    const goalRepo = new Repository(join(goalCandidate, 'native.sqlite'), false, false, true, true, host, 'native-takeover')
    try {
      assert.equal(goalRepo.nativeThread(target)?.nativeId, target.id)
      assert.equal(goalRepo.nativeThread(archive)?.nativeId, archive.id)
      assert.equal(goalRepo.hostedThreadProof()?.bindings.find(binding => binding.target.ai === archive.ai)?.home, claudeHome)
      assert.deepEqual(goalRepo.hostedGoalProof()?.triggers.map(row => [row.name, row.session_id, row.next_time, row.revision]),
        [['工程维护', branch.id, null, 7]])
      assert.deepEqual(goalRepo.sessionTriggers(branch).map(row => [row.name, row.enabled, row.next_time, row.revision]),
        [['工程维护', true, null, 7]])
      assert.ok(goalRepo.nextGoalWake([])!.due >= goalStart + 45_500)
      goalRepo.clearGoalWake(target)
      goalRepo.armGoal(target, target.id, goalStart)
      assert.equal(goalRepo.nextGoalWake([])?.due, goalStart + 45_500)
      const editor = { id: 'new-editor-2', name: 'Editor', superuser: false }
      goalRepo.submit('after-original-thread-takeover', { session: branch }, '继续原会话', [], editor)
      const queued = goalRepo.claim()
      assert.equal(queued?.item.id, 'after-original-thread-takeover')
      assert.equal(queued?.attempt?.nativeId, branch.id)
      assert.equal(queued?.attempt?.phase, 'original')
    } finally { goalRepo.close() }
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(native, { ...mirrorBaseline,
      stoppedPrivateCensus: async () => ({ node: 'legacy-node', scopes: [], copyId: deliveryCopy }) }), { stoppedPrivateScopeComplete: true })
    for (const copyId of [undefined, 'b'.repeat(32)]) {
      await assert.rejects(verifyLegacyHostedTakeover(native, { ...mirrorBaseline,
        stoppedPrivateCensus: async () => ({ node: 'legacy-node', scopes: [], copyId }) }), /私人数据清点.*同一份迁移副本/)
    }
    fixture.updates.activeCatalogChanged = true
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /会话或分组目录与封存不一致/)
    fixture.updates.activeCatalogChanged = false
    fixture.updates.changed = true
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /会话转录、设置或附件与封存不一致/)
    fixture.updates.changed = false
    fixture.updates.omittedTraceChanged = true
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /会话转录、设置或附件与封存不一致/)
    fixture.updates.omittedTraceChanged = false
    fixture.updates.historyFileChanged = true
    await assert.rejects(verifyLegacyHostedTakeover(native, mirrorBaseline), /会话转录、设置或附件与封存不一致/)
    fixture.updates.historyFileChanged = false
    fixture.updates.cards = true
    const privateAcl = join(root.path, 'private-acl')
    const privateNative = join(root.path, 'private-native')
    const privateMapping = { target: host, accounts, superuserOnly: ['history'],
      privateDocuments: [{ source: 'owner-1', tokenEnv: 'LINGNET_LEGACY_DOCUMENT_TOKEN_OWNER', sessions: [target] }],
      privateCards: [{ source: 'owner-1', tokenEnv: 'LINGNET_LEGACY_CARD_TOKEN_OWNER', sessions: [target] },
        { source: 'reader-3', tokenEnv: 'LINGNET_LEGACY_CARD_TOKEN_READER', sessions: [target] }] }
    const privateEnv = { LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_DOCUMENT_TOKEN_OWNER: 'cards-owner-1',
      LINGNET_LEGACY_CARD_TOKEN_OWNER: 'cards-owner-1', LINGNET_LEGACY_CARD_TOKEN_READER: 'cards-reader-3' }
    await stageLegacyAcl(candidate, privateAcl, privateMapping, privateEnv)
    await execute(process.execPath, [cli, 'stage-legacy-hosted-takeover', privateAcl, privateNative, '--source-stopped'])
    const privateBaseline = { ...mirrorBaseline, acl: privateAcl, stoppedPrivate: { mapping: privateMapping, env: privateEnv } }
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(privateNative, privateBaseline), { stoppedPrivateMatches: true })
    fixture.updates.privateMirrorCopy = 'd'.repeat(32)
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, privateBaseline), /同一份迁移副本/)
    fixture.updates.privateMirrorCopy = ''
    fixture.updates.mirrorCopy = deliveryCopy
    const privateScope = { ai: target.ai, id: String(target.id), owner: 'owner-1', memos: 1, excerpts: 1, documents: 1 }
    const withCensus = (scopes: Array<typeof privateScope>, node = 'legacy-node') => ({
      ...privateBaseline, stoppedPrivateCensus: async () => ({ node, scopes, copyId: deliveryCopy }),
    })
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(privateNative, withCensus([privateScope])),
      { stoppedPrivateMatches: true, stoppedPrivateScopeComplete: true })
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, withCensus([privateScope], 'other-node')), /清点节点与全量目录封存不一致/)
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, withCensus([{ ...privateScope, documents: 2 }])), /条数与权限候选不一致/)
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, withCensus([
      privateScope, { ...privateScope, owner: 'unmapped', id: 'out-of-catalog' },
    ])), /有 1 个范围未覆盖/)
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, { ...privateBaseline, stoppedPrivate: undefined }), /需要原权限映射/)
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, { ...privateBaseline,
      stoppedPrivate: { mapping: { ...privateMapping, privateCards: [] }, env: privateEnv } }), /私人备忘、摘录或文件引用与封存不一致/)
    fixture.updates.privateDocumentChanged = true
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, privateBaseline), /私人备忘、摘录或文件引用与封存不一致/)
    fixture.updates.privateDocumentChanged = false
    fixture.updates.privateMemoChanged = true
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, privateBaseline), /私人备忘、摘录或文件引用与封存不一致/)
    fixture.updates.privateMemoChanged = false
    fixture.updates.privateReaderMemoAdded = true
    await assert.rejects(verifyLegacyHostedTakeover(privateNative, privateBaseline), /私人备忘、摘录或文件引用与封存不一致/)
    fixture.updates.privateReaderMemoAdded = false
    lateWrite = true
    await assert.rejects(verifyLegacyHostedTakeover(native, stoppedBaseline), /停写后的旧版投递状态与封存不一致/)
    lateWrite = false
    await stageLegacyBatch(origin, token, targets, partial, { ...options, completeDirectory: false })
    await assert.rejects(verifyTakeover('--complete-baseline', acl, partial), /要求全量目录候选/)
    writeFileSync(mapping, JSON.stringify({ target: { ...host, issuer: 'codehub' }, accounts, superuserOnly: ['history'] }))
    await execute(process.execPath, [cli, 'stage-legacy-acl', candidate, mapping, otherAcl])
    await assert.rejects(verifyTakeover('--complete-baseline', otherAcl, candidate), /封存不匹配/)
    writeFileSync(mapping, JSON.stringify({ target: host, accounts: accounts.map(row => ({ ...row, target: row.target + '-remapped' })),
      superuserOnly: ['history'] }))
    await execute(process.execPath, [cli, 'stage-legacy-acl', candidate, mapping, remappedAcl])
    await assert.rejects(verifyTakeover('--complete-baseline', remappedAcl, candidate), /封存不匹配/)
  })
})

test('batch publication fails closed on a missing parent, unstable source or invalid feedback association', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-no-batch-'))
  const candidate = join(root, 'candidate')
  try {
    await withFixture(async (origin, harness) => {
      harness.updates.batch = true
      await assert.rejects(stageLegacyBatch(origin, token, [branch], candidate), /缺少父项/)
      assert.equal(existsSync(candidate), false)
      assert.ok(harness.requests.every(request => !request.endsWith('/messages')))
    })
    for (const [flag, expected] of [
      ['aclDenied', /读取失败/], ['aclChanged', /分组权限在迁移期间变化/], ['orderChanged', /会话目录在迁移期间变化/],
      ['feedbackChanged', /评论在迁移期间变化/], ['feedbackScope', /评论导出包含越界/],
      ['categoriesChanged', /反馈类别在迁移期间变化/],
      ['settingsChanged', /会话设置在读取期间变化/],
      ['feedbackOrphan', /评论无法核实/], ['feedbackRole', /评论无法核实/], ['feedbackDuplicate', /评论导出包含越界/],
      ['feedbackIncomplete', /导出条数与索引不符/],
      ['favoritesChanged', /收藏在迁移期间变化/], ['favoritesOrphan', /收藏无法核实/], ['favoritesScope', /收藏导出范围/],
    ] as const) await withFixture(async (origin, harness) => {
      harness.updates.batch = true
      harness.updates[flag] = true
      await assert.rejects(stageLegacyBatch(origin, token, [branch, target], candidate), expected)
      assert.equal(existsSync(candidate), false)
    })
  } finally { rmdirSync(root) }
})

test('legacy automatic scheduling reopens with saved settings and respects the imported pause', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-autoplan-'))
  await withFixture(async (origin, harness) => {
    harness.updates.planner = true
    const batch = join(root.path, 'batch')
    const stage = () => stageLegacyBatch(origin, token, [target], batch, { includeOutbox: true })
    harness.updates.plannerMissing = true
    await assert.rejects(stage(), /需要完整设置快照/)
    harness.updates.plannerMissing = false
    harness.updates.plannerResource = 'old-resource'
    await assert.rejects(stage(), /供应缺少映射/)
    harness.updates.plannerResource = ''
    assert.equal((await stage()).autoPlanSessions, 1)
    const manifest = await verifyLegacyHistory(batch)
    assert.ok('autoPlanSessions' in manifest)
    assert.equal(manifest.autoPlanSessions, 1)
    const issuer = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
    const acl = join(root.path, 'acl'), write = join(root.path, 'write')
    await stageLegacyAcl(batch, acl, { target: issuer, superuserOnly: [], accounts: [
      { source: 'owner-1', target: 'A' }, { source: 'editor-2', target: 'B' }, { source: 'reader-3', target: 'C' },
    ] })
    await stageLegacyWriteRehearsal(acl, write)
    const file = join(write, 'preview.sqlite')
    const reopen = () => new Repository(file, false, false, false, true, issuer, true)
    const owner = { id: 'A', name: 'Owner', superuser: false }
    let repo = reopen()
    try {
      repo.submit('plan-new-1', { session: target }, '第一条', [], owner)
      repo.submit('plan-new-2', { session: target }, '第二条', [], owner)
      assert.equal(repo.conversation(target, owner).queueAutoPlan, true)
      assert.deepEqual(repo.autoQueuePlans(), [])
      repo.setQueuePaused(target, false, owner)
      repo.close()
      repo = reopen()
      const [ready] = repo.autoQueuePlans()
      assert.equal(ready?.settings.model, 'fixture-planner')
      assert.equal(ready?.settings.effort, 'high')
      assert.deepEqual(ready?.rows.map(row => row.id), ['plan-new-1', 'plan-new-2'])
      assert.equal(repo.claim(), undefined)
    } finally { repo.close() }
  })
})

test('private card migration rejects mismatched or changed sources and preserves a detached excerpt', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-private-cards-'))
  await withFixture(async (origin, harness) => {
    const batch = join(root.path, 'batch')
    const acl = join(root.path, 'acl')
    const write = join(root.path, 'write')
    harness.updates.sealedOutbox = true
    await stageLegacyBatch(origin, token, [target], batch, { includeOutbox: true })
    harness.updates.cards = true
    const issuer = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
    const plan = { target: issuer, superuserOnly: [], accounts: [
      { source: 'owner-1', target: 'A' }, { source: 'editor-2', target: 'B' }, { source: 'reader-3', target: 'C' },
      { source: '@standalone', target: 'D' },
    ], privateCards: [
      { source: 'owner-1', tokenEnv: 'LINGNET_LEGACY_CARD_TOKEN_A', sessions: [target] },
      { source: '@standalone', tokenEnv: 'LINGNET_LEGACY_CARD_TOKEN_D', sessions: [target] },
    ] }
    const env = { LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_CARD_TOKEN_A: 'cards-reader-3',
      LINGNET_LEGACY_CARD_TOKEN_D: 'cards-owner-1' }
    await assert.rejects(stageLegacyAcl(batch, acl, plan, env), /登录身份与私人卡片账号映射不符/)
    env.LINGNET_LEGACY_CARD_TOKEN_A = 'cards-owner-1'
    await assert.rejects(stageLegacyAcl(batch, acl, plan, env), /登录身份与私人卡片账号映射不符/)
    env.LINGNET_LEGACY_CARD_TOKEN_D = 'cards-standalone'
    harness.updates.cardDrift = true
    await assert.rejects(stageLegacyAcl(batch, acl, plan, env), /私人卡片在迁移期间变化/)
    assert.equal(existsSync(acl), false)
    harness.updates.cardDrift = false
    const localPlan = { ...plan, privateCards: plan.privateCards.map(({ source, sessions }) => ({ source, sessions })) }
    let snapshots = 0
    await assert.rejects(stageLegacyAcl(batch, acl, localPlan, { ...env, LINGNET_LEGACY_TOKEN: token }, false,
      async (scopes, node) => {
        assert.equal(node, 'legacy-node')
        return { groups: scopes.map(scope => ({ owner: scope.owner, session: target, cards: [] })),
          sha256: (++snapshots === 1 ? 'a' : 'b').repeat(64) }
      }), /私人卡片快照在迁移期间变化/)
    assert.equal(existsSync(acl), false)
    await stageLegacyAcl(batch, acl, plan, env)
    assert.deepEqual((await verifyLegacyAcl(acl)).privateCards, { memos: 2, excerpts: 1 })
    await stageLegacyWriteRehearsal(acl, write)
    const repo = new Repository(join(write, 'preview.sqlite'), false, false, false, true, issuer, true)
    try {
      const owner = { id: 'A', name: 'Owner', superuser: false }
      const reader = { id: 'C', name: 'Reader', superuser: false }
      const { memos, excerpts } = repo.conversation(target, owner)
      assert.equal(memos[0]?.id, 'private-memo')
      assert.deepEqual(repo.conversation(target, { id: 'D', name: 'Former standalone', superuser: true }).memos
        .map(memo => memo.id), ['standalone-memo'])
      const saved = excerpts[0]!
      assert.equal(saved.text, '已保存的摘录')
      assert.equal(saved.sourceMissing, true)
      assert.deepEqual(repo.conversation(target, reader).excerpts, [])
      assert.throws(() => repo.saveExcerpt(target, saved.messageId, '不可代改', reader), { status: 404 })
      assert.equal(repo.saveExcerpt(target, saved.messageId, '保留的副本可编辑', owner).sourceMissing, true)
      const before = new Repository(join(acl, 'preview.sqlite'), false, true, false, true, issuer)
      try {
        assert.deepEqual(projectLegacyWebCards(before.db, repo.db).excerpts, [{
          ...target, owner: 'owner-1', expectedFolder: 'source', expected: '已保存的摘录', current: '保留的副本可编辑',
          message: 'removed-original', role: 'assistant',
        }])
      } finally { before.close() }
    } finally { repo.close() }
  })
})

test('a sealed mirror retains CodeYun archive access and holds an unpaused queue for receipt review', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-stopped-unpaused-'))
  const batch = join(root.path, 'batch')
  const acl = join(root.path, 'acl')
  const candidate = join(root.path, 'candidate')
  const copyId = 'e'.repeat(32)
  const host = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
  const source: LegacyDeliverySource = (targets, node) => {
    const frames = [{ type: 'header', format: 'lingnet-session-delivery-v1', node_id: node, copy_id: copyId },
      ...targets.map(ref => {
        const selected = ref.id === target.id
        const isArchive = ref.id === archive.id
        return { type: 'session', ...ref, view: { migration: 3, manual_paused: isArchive,
          ...(isArchive ? { operator_paused: false } : {}), items: selected ? [unpausedItem] : [] },
          receipts: { outbox: selected ? [{ id: unpausedItem.id, request_id: unpausedItem.request_id, delivered: null }] : [], chat: [] } }
      }), { type: 'end', sessions: targets.length }]
    return readLegacyDeliveryStream(new Response(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n').body!, targets, node)
  }
  await withFixture(async (origin, fixture) => {
    Object.assign(fixture.updates, { batch: true, completeCensus: true, emptyFolder: true, stoppedUnpaused: true,
      mirror: 'online-preview', mirrorCopy: copyId, archiveAudience: 'codeyun' })
    const stage = (stoppedSource: boolean) => stageLegacyBatch(origin, token, undefined, batch,
      { completeDirectory: true, includeAllFolders: true, includeOutbox: true, deliverySource: source, stoppedSource })
    await assert.rejects(stage(false), /须先暂停/)
    await assert.rejects(stage(true), /在线预演镜像不能用于停写验封/)
    fixture.updates.mirror = 'stopped-copy'
    fixture.updates.mirrorCopy = 'f'.repeat(32)
    await assert.rejects(stage(true), /同一份迁移副本/)
    fixture.updates.mirrorCopy = copyId
    const mappingFile = join(root.path, 'supplier-mapping.json')
    fixture.updates.exportOtherSettings = true
    const combinationsFile = join(root.path, 'combinations.json')
    const sourceDigest = '1'.repeat(64)
    writeFileSync(mappingFile, '{}')
    writeFileSync(combinationsFile, JSON.stringify(sealCombinationStage({ sourceDigest, policies: {},
      emptyHarnesses: [], blockedModels: [], unsupportedHarnesses: [] })))
    let supplierNode = 'different-node'
    const supplierRequests: string[] = []
    const routing = createServer((req, res) => {
      assert.equal(req.method, 'GET')
      assert.equal(req.headers.authorization, 'Bearer ' + token)
      const route = req.url?.slice(path.length) ?? ''
      supplierRequests.push(route)
      const payload = route === '/node' ? { config: { node_id: supplierNode } } : route === '/combos/profile' ? {
        current_digest: sourceDigest, profile: { format: 'lingnet.ai-profile', schema_version: 1,
          supply_order: [], settings: { routes: {} } },
      } : undefined
      res.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload ?? {}))
    }).listen(0, '127.0.0.1')
    await once(routing, 'listening')
    try {
      const routeAddress = routing.address()
      assert.ok(routeAddress && typeof routeAddress !== 'string')
      const stageWithSuppliers = () => stageLegacyBatch(origin, token, undefined, join(root.path, 'supplier-batch'), {
        completeDirectory: true, includeAllFolders: true, includeOutbox: true, deliverySource: source, stoppedSource: true,
        suppliers: { mapping: mappingFile, combinations: combinationsFile, sourceOrigin: 'http://127.0.0.1:' + routeAddress.port },
      })
      await assert.rejects(stageWithSuppliers(), /供应来源节点与停写镜像不符/)
      assert.deepEqual(supplierRequests.splice(0), ['/node'])
      supplierNode = 'legacy-node'
      assert.partialDeepStrictEqual(await stageWithSuppliers(), { completeDirectory: true, supplierSessions: 0 })
      assert.deepEqual(supplierRequests, ['/node', '/combos/profile', '/combos/profile', '/node'])
      assert.equal(fixture.requests.some(request => request.includes('/combos/profile')), false)
    } finally { await new Promise<void>(resolve => routing.close(() => resolve())) }
    fixture.updates.exportOtherSettings = false
    assert.partialDeepStrictEqual(await stage(true), { outboxItems: 1, archivedSessions: 1 })
    const policy = await stageLegacyAcl(batch, acl, { target: host,
      accounts: ['owner-1', 'editor-2', 'reader-3'].map(source => ({ source, target: 'new-' + source })),
      superuserOnly: [] })
    assert.partialDeepStrictEqual(policy, { archiveAudience: 'codeyun' })
    await stageLegacyHostedTakeover(acl, candidate, true)
    await assert.rejects(verifyLegacyHostedTakeover(candidate, { acl, batch }), /须核对原镜像和投递快照/)
    const baseline = { acl, batch, stoppedSource: { origin, token }, stoppedDelivery: source }
    fixture.updates.archiveAudience = ''
    await assert.rejects(verifyLegacyHostedTakeover(candidate, baseline), /旧版历史访问范围与封存不一致/)
    fixture.updates.archiveAudience = 'codeyun'
    await verifyLegacyHostedTakeover(candidate, baseline)
    await activateLegacyHostedTakeover(candidate, host)
    const repo = new Repository(join(candidate, 'native.sqlite'), false, false, true, true, host, 'native-takeover')
    try {
      const member = { id: 'member-through-host', name: '普通成员', superuser: false }
      assert.deepEqual(repo.archivePage(0, {}, member).sessions.map(({ id }) => id), [archive.id])
      assert.equal(repo.overview(true, member).folders.find(row => row.id === 'history')?.permission, 'read')
      assert.equal(repo.conversation(archive, member).session.id, archive.id)
      assert.throws(() => repo.requireSessionRole(archive, 'edit', member), { status: 403 })
      assert.throws(() => repo.conversation(target, member), { status: 404 })
      const view = repo.conversation(target)
      assert.equal(view.legacyOutbox?.manualPaused, false)
      assert.equal(view.legacyOutbox?.sourceStopped, true)
      const agentRepair = { session: target, agents: [{ id: 'sealed-agent', status: 'completed' as const, label: '旧任务' }],
        messages: [{ id: 'old-question', role: 'user' as const, text: '旧原生线程' }] }
      assert.throws(() => repo.installLegacyAgentHistory([{ ...agentRepair,
        messages: [{ ...agentRepair.messages[0]!, text: '不同转录' }] }]), { status: 409 })
      assert.deepEqual(repo.installLegacyAgentHistory([agentRepair]), { updated: [target], agents: 1 })
      assert.deepEqual(repo.installLegacyAgentHistory([agentRepair]), { updated: [], agents: 0 })
      assert.deepEqual(repo.conversation(target).agents, agentRepair.agents)
      assert.deepEqual(repo.conversation(target).messages, view.messages)
      assert.equal(view.queuePaused, true)
      assert.equal(repo.claim(), undefined)
      const [item] = view.queue
      assert.ok(item?.deliveryEvidence?.decisions.includes('restore-queue'))
      const legacyState = repo.db.prepare('SELECT data FROM legacy_outbox_state WHERE session=?').get(keyOf(target))!.data
      repo.db.prepare("UPDATE legacy_outbox_state SET data=json_set(data,'$.failedTurn',json('true'),'$.turnStatus','failed') WHERE session=?")
        .run(keyOf(target))
      const uncertainHead = repo.conversation(target).queue[0]!
      assert.deepEqual(uncertainHead.deliveryEvidence?.decisions, ['discard'])
      assert.equal(uncertainHead.deliveryEvidence?.checkpoint, 'unverified')
      repo.db.prepare('UPDATE legacy_outbox_state SET data=? WHERE session=?').run(legacyState, keyOf(target))
      repo.reconcileDelivery(target, item.id, 'restore-queue', item.deliveryEvidence!.revision, '已核对停写投递回执')
      assert.equal(repo.claim(), undefined)
      repo.setQueuePaused(target, false)
      const oldClaim = repo.claim()
      assert.equal(oldClaim?.item.text, unpausedItem.text)
      repo.settle(target, oldClaim!.item.id, { text: '原待发项已结算', model: 'fixture', nativeId: 'old-completed-thread' })
      const editor = { id: 'new-editor-2', name: 'Editor', superuser: false }
      const resume = { reopenArchived: true as const, allowed: [] }
      const history = repo.conversation(archive, editor).messages
      assert.equal(repo.canReopenArchive(archive, member), false)
      assert.throws(() => repo.submit('archive-denied', { session: archive }, '未授权的续问', [], member, resume), { status: 403 })
      assert.equal(repo.canReopenArchive(archive, editor), true)
      assert.throws(() => repo.submit('archive-invalid', { session: archive }, '模型无效', [], editor,
        { ...resume, requested: 'not-in-the-catalog' }), { status: 422 })
      assert.equal(repo.conversation(archive, editor).session.archived, true)
      const reopened = repo.submit('archive-accepted', { session: archive }, '沿用已有历史', [], editor, resume)
      assert.equal(reopened.id, archive.id)
      assert.equal(reopened.folder, 'source')
      assert.ok(!reopened.archived)
      assert.equal(repo.submit('archive-accepted', { session: archive }, '沿用已有历史', [], editor, resume).id, archive.id)
      const continued = repo.conversation(archive, editor)
      assert.deepEqual(continued.messages, history)
      assert.equal(continued.queuePaused, false)
      assert.equal(continued.queue.filter(entry => entry.id === 'archive-accepted').length, 1)
      assert.throws(() => repo.conversation(archive, member), { status: 404 })
      const resumed = repo.claim()
      assert.equal(resumed?.item.id, 'archive-accepted')
      assert.equal(resumed?.attempt?.phase, 'migration')
      assert.ok(resumed?.attempt?.context?.includes(archive.id))
      repo.settle(archive, 'archive-accepted', { text: '沿用历史的答复', model: 'fixture', nativeId: 'continued-native-thread' })
      const supplement = { ai: 'codex', id: 'late-archived-codex' } as const
      const repairRow = (id: string) => ({
        session: { ...supplement, id, name: '交接窗口的归档', folder: 'history', parent: null,
          archived: true, status: 'idle' as const, updatedAt: now, memoCount: 0, queueCount: 0 },
        messages: [{ message: { id: 'legacy-late-answer', role: 'assistant' as const, text: '验封的答复', createdAt: now },
          files: [{ name: '原始附件.txt', type: 'text/plain', bytes: textFile }] }],
        comments: [], favorites: [], receipts: [{ source: 'outbox' as const, id: 'late-receipt',
          requestId: 'late-request', delivered: true }],
      })
      const original = repo.conversation(target)
      const proof = { folder: 'history', sha256: 'd'.repeat(64), items: [repairRow(supplement.id)] }
      assert.throws(() => repo.installLegacyCodexArchives({ ...proof, items: [...proof.items, repairRow('old-completed-thread')] }),
        /原生线程已绑定/)
      assert.equal(repo.hasSession(supplement), false)
      assert.deepEqual(repo.installLegacyCodexArchives(proof), { imported: 1, repeated: false })
      assert.deepEqual(repo.installLegacyCodexArchives(proof), { imported: 0, repeated: true })
      assert.deepEqual(repo.conversation(target), original)
      const added = repo.conversation(supplement, member)
      assert.equal(added.session.archived, true)
      assert.equal(added.messages[0]?.text, '验封的答复')
      const attachment = added.messages[0]?.attachments?.[0]
      assert.ok(attachment)
      assert.deepEqual(Buffer.from(repo.attachment(attachment.id, member)!.bytes), textFile)
      assert.equal(repo.legacyBrowserSubmission(supplement, 'late-receipt', member).accepted, true)

      const inheritedTask = (id: string, turnId: string): LegacyPeerTakeover => ({ id, title: '节点历史任务', created: now * 1000,
        updated: now * 1000, requester: { kind: 'device', id: 'original-peer', display_name: '原设备', session: 'original-requester' },
        threads: { codex: 'old-verified-reference' }, turns: [{ id: turnId, requestId: turnId + '-request', runtime: 'codex',
          model: 'fixture', created: now * 1000, started: null, state: 'completed', snapshot: { id: turnId, session_id: id,
            status: 'completed', runtime: 'codex', model: 'fixture', request_type: 'ask', requester: { id: 'original-peer' },
            context: {}, instruction: '旧任务正文', result_report: { final_message: '旧任务答复' }, finished_at: now } }] })
      const task = inheritedTask('old-peer-task', 'old-peer-turn')
      const shadow = { ...inheritedTask('old-shadow-task', 'old-shadow-turn'), threads: { codex: 'old-completed-thread' } }
      const alias = { ...inheritedTask('old-alias-task', 'old-alias-turn'), threads: { codex: supplement.id } }
      const taskRef = { ai: 'codex', id: task.id } as const
      const source = 'e'.repeat(64)
      assert.throws(() => repo.installLegacyPeerTaskHistory(source, [task, inheritedTask(target.id, 'other-turn')]), /编号已占用/)
      assert.equal(repo.importedPeerHistory(task.id), false)
      assert.equal(repo.hasSession(taskRef), false)
      assert.deepEqual(repo.installLegacyPeerTaskHistory(source, [task, shadow, alias]), { sessions: 3, turns: 3, repeated: false })
      assert.deepEqual(repo.installLegacyPeerTaskHistory(source, [task]), { sessions: 0, turns: 0, repeated: true })
      assert.throws(() => repo.installLegacyPeerTaskHistory('a'.repeat(64), [task]), /另一份/)
      assert.equal(repo.conversation(taskRef).session.archived, true)
      assert.deepEqual(repo.conversation(taskRef).messages.map(row => row.text), ['旧任务正文', '旧任务答复'])
      assert.equal(repo.legacyPeerTaskReceipt('old-peer-turn-request')?.id, 'old-peer-turn')
      assert.equal(repo.nativeThread(taskRef), undefined)
      assert.throws(() => repo.conversation(taskRef, member), { status: 404 })
      const binding = (session: string, nativeId: string): LegacyPeerThreadBinding => ({ session, cwd: root.path,
        transcript: { target: { ai: 'codex', id: nativeId }, home: root.path, rollout: 'verified.jsonl', sha256: 'f'.repeat(64), supplier: null } })
      repo.pinWorkingDirectory(supplement, root.path)
      repo.db.prepare('INSERT INTO session_suppliers VALUES (?,?)').run(keyOf(supplement), combinationSupplier)
      const mapped = { ...binding(alias.id, supplement.id), owner: true as const, needsSupplier: true as const }
      const bindings = [binding(task.id, 'old-verified-reference'), binding(shadow.id, 'old-completed-thread'), mapped]
      assert.deepEqual(repo.bindLegacyPeerTaskThreads(source, bindings, false), { available: 2, bound: 0, alreadyBound: 0, conflicts: 1, sharedOwners: 1 })
      assert.deepEqual(repo.peerTaskWebSessions(alias.id, member), [])
      assert.equal(repo.nativeThread(taskRef), undefined)
      assert.deepEqual(repo.bindLegacyPeerTaskThreads(source, bindings, true), { available: 2, bound: 2, alreadyBound: 0, conflicts: 1, sharedOwners: 1 })
      assert.deepEqual(repo.bindLegacyPeerTaskThreads(source, bindings, true), { available: 0, bound: 0, alreadyBound: 2, conflicts: 1, sharedOwners: 1 })
      assert.equal(repo.nativeThread(taskRef)?.nativeId, 'old-verified-reference')
      assert.equal(repo.nativeThread(target)?.nativeId, 'old-completed-thread')
      assert.deepEqual(repo.importedPeerThreadBinding(taskRef), bindings[0])
      assert.equal(repo.nativeThread({ ai: 'codex', id: alias.id }), undefined)
      assert.deepEqual(repo.importedPeerThreadBinding({ ai: 'codex', id: alias.id }), mapped)
      assert.deepEqual(repo.peerTaskWebSessions(alias.id, member), [supplement])
      assert.deepEqual(repo.peerTaskWebSessions(task.id, member), [])
      assert.deepEqual(repo.peerTaskWebSessions(shadow.id, member), [])
      assert.throws(() => repo.submit('should-not-queue', { session: taskRef }, '暂不派发', [], undefined, resume), /接续尚未放行/)
      assert.equal(repo.conversation(taskRef).queue.length, 0)
    } finally { repo.close() }
    const backup = join(root.path, 'native-backup')
    const selection = join(root.path, 'selected.json')
    const output = join(root.path, 'rollback.json')
    await backupWorkspace('native', candidate, backup)
    writeFileSync(selection, JSON.stringify([archive]))
    assert.partialDeepStrictEqual(await exportLegacyWebRollback(acl, batch, backup, selection, output, true),
      { sessions: 1, completed: 1 })
    const wire = JSON.parse(readFileSync(output, 'utf8'))
    assert.partialDeepStrictEqual(wire.sessions[0], { ...archive, folder: 'source', reopened: true, base: 1 })
  })
})

test('the original web archive resumes its verified peer transcript in the resolved Claude supplier',
  { skip: !process.env.LINGNET_SMOKE_CLAUDE, timeout: 60_000 }, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-web-peer-claude-'))
    const executable = process.env.LINGNET_SMOKE_CLAUDE!
    const oldHome = join(root.path, 'stopped-claude')
    const freshHome = join(root.path, 'default-claude')
    const selectedHome = join(root.path, 'selected-claude')
    const candidate = join(root.path, 'candidate')
    const database = join(candidate, 'native.sqlite')
    const batch = join(root.path, 'batch')
    const acl = join(root.path, 'acl')
    const model = 'claude-sonnet-4-6'
    const original = '隔离验收的旧线程问题'
    const originalReply = '旧线程原始答复'
    const next = '从网页在同一线程续问'
    const continuedReply = '已沿用原线程回答'
    const owner = { id: 'new-owner-1', name: '隔离管理员', superuser: true }
    const inputs: string[] = []
    const modelServer = createServer(async (req, res) => {
      if (req.url === '/identity' && req.headers.authorization === 'Bearer owner-fixture') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ issuer: 'codeyun', ...owner }))
      }
      if (!req.url?.startsWith('/v1/messages') || req.headers['x-api-key'] !== 'claude-fixture') return res.writeHead(404).end()
      let body = ''
      for await (const chunk of req) body += chunk
      inputs.push(body)
      streamClaude(res, body.includes(next) ? continuedReply : originalReply)
    }).listen(0, '127.0.0.1')
    await once(modelServer, 'listening')
    try {
      const address = modelServer.address()
      assert.ok(address && typeof address === 'object')
      const service = 'http://127.0.0.1:' + address.port
      const host = { issuer: 'codeyun', origin: service, verifier: service + '/identity' } as const
      mkdirSync(oldHome)
      mkdirSync(freshHome)
      const cliEnv = { HOME: root.path, USERPROFILE: root.path, ANTHROPIC_BASE_URL: service,
        ANTHROPIC_API_KEY: 'claude-fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
      const standalone = await execute(executable, ['-p', original, '--model', model, '--session-id', archive.id,
        '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], {
        cwd: root.path, windowsHide: true, timeout: 20_000,
        env: { ...process.env, ...cliEnv, CLAUDE_CONFIG_DIR: oldHome, ANTHROPIC_AUTH_TOKEN: '' },
      })
      assert.match(standalone.stdout, new RegExp(originalReply))
      const [verified] = await auditStoppedNativeThreads([{ row: { target: archive, supplier: null }, source: oldHome, home: freshHome }],
        AbortSignal.timeout(6_000))
      assert.ok(verified?.binding?.source)
      const transcript = verified.binding

      const copyId = 'a'.repeat(32)
      const source: LegacyDeliverySource = (targets, node) => readLegacyDeliveryStream(new Response([
        { type: 'header', format: 'lingnet-session-delivery-v1', node_id: node, copy_id: copyId },
        ...targets.map(ref => ({ type: 'session', ...ref, view: { migration: 3, manual_paused: true,
          ...(ref.id === archive.id ? { operator_paused: false } : {}), items: [] }, receipts: { outbox: [], chat: [] } })),
        { type: 'end', sessions: targets.length },
      ].map(frame => JSON.stringify(frame)).join('\n').concat('\n')).body!, targets, node)
      await withFixture(async (origin, fixture) => {
        Object.assign(fixture.updates, { batch: true, completeCensus: true, stoppedUnpaused: true,
          mirror: 'stopped-copy', mirrorCopy: copyId, archiveAudience: 'codeyun', stoppedQueues: Object.fromEntries(
            [target, branch, archive].map(ref => [ref.id, { manual_paused: true,
              ...(ref.id === archive.id ? { operator_paused: false } : {}), items: [] }])) })
        await stageLegacyBatch(origin, token, undefined, batch,
          { completeDirectory: true, includeAllFolders: true, includeOutbox: true, deliverySource: source, stoppedSource: true })
        await stageLegacyAcl(batch, acl, { target: host, accounts: ['owner-1', 'editor-2', 'reader-3'].map(id => ({ source: id, target: 'new-' + id })),
          superuserOnly: [] })
      })
      await stageLegacyHostedTakeover(acl, candidate, true)
      await activateLegacyHostedTakeover(candidate, host)
      const peer = { ai: archive.ai, id: 'original-peer-history' }
      const seal = 'c'.repeat(64)
      const binding: LegacyPeerThreadBinding = { session: peer.id, cwd: root.path, transcript, owner: true, needsSupplier: true }
      const fixtureRepo = new Repository(database, false, false, true, true, host, 'native-takeover')
      try {
        assert.equal(fixtureRepo.pinWorkingDirectory(archive, root.path), root.path)
        fixtureRepo.db.prepare('INSERT INTO session_suppliers VALUES (?,?)').run(keyOf(archive), combinationSupplier)
        fixtureRepo.installLegacyPeerTaskHistory(seal, [{ id: peer.id, title: '旧节点任务', created: now * 1000, updated: now * 1000,
          threads: { [archive.ai]: archive.id }, requester: { kind: 'device', id: 'peer-fixture', display_name: '隔离节点', session: '' },
          turns: [{ id: 'original-peer-turn', runtime: archive.ai, model, requestId: null, state: 'completed',
            created: now * 1000, started: now * 1000, snapshot: { id: 'original-peer-turn', session_id: peer.id, runtime: archive.ai,
              model, status: 'completed', request_type: 'ask', instruction: original, requester: { id: 'peer-fixture' }, context: {},
              result_report: { final_message: originalReply }, finished_at: now } }] }])
        assert.equal(fixtureRepo.bindLegacyPeerTaskThreads(seal, [binding], true).sharedOwners, 1)
        assert.equal(fixtureRepo.nativeThread(archive), undefined)
      } finally { fixtureRepo.close() }
      const runner = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(
        "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"), 'server/main.ts'], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
          LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_DATA_DIR: candidate, LINGNET_WORKDIR: root.path,
          LINGNET_LEGACY_HOSTED_TAKEOVER: '1', LINGNET_ACL_REHEARSAL_ISSUER: 'codeyun',
          LINGNET_HOST_ORIGIN: service, LINGNET_HOST_VERIFY_URL: host.verifier,
          LINGNET_CLAUDE_HOME: freshHome, LINGNET_CLAUDE_EXECUTABLE: executable, LINGNET_CLAUDE_MODEL: model,
          LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_COMBINATION: JSON.stringify({ [model]: ['selected'] }),
          LINGNET_CLAUDE_SUPPLIERS: '[{"id":"selected","label":"已选供应"}]',
          LINGNET_CLAUDE_SUPPLIER_SELECTED_HOME: selectedHome, LINGNET_CLAUDE_SUPPLIER_SELECTED_MODEL: model,
          ...Object.fromEntries(Object.entries(cliEnv).map(([name, value]) => ['LINGNET_CLAUDE_SUPPLIER_SELECTED_ENV_' + name, value])),
        },
      })
      const exited = once(runner, 'close')
      try {
        const base = await listening(runner)
        const headers = { Authorization: 'Bearer owner-fixture' }
        const body = new FormData()
        body.set('payload', JSON.stringify({
          id: 'web-archive-resume', owner: owner.id, target: { session: archive }, text: next, model,
          reopenArchived: true, continuationPermission: 'runner-default',
        }))
        const submitted = await fetch(base + '/api/submissions', { method: 'POST', headers, body })
        assert.equal(submitted.status, 200, submitted.ok ? undefined : await submitted.text())
        const url = base + '/api/sessions/' + keyOf(archive)
        const check = async () => {
          const response = await fetch(url, { headers })
          assert.equal(response.status, 200)
          return response.json()
        }
        await delay(100)
        let reopened = await check()
        for (let count = 0; reopened.queue.length && count < 180; count++) {
          await delay(100)
          reopened = await check()
        }
        assert.deepEqual(reopened.queue, [])
        assert.equal(reopened.session.id, archive.id)
        assert.ok(reopened.messages.some((message: { text: string }) => message.text === continuedReply))
        assert.ok(inputs.some(input => input.includes(original) && input.includes(originalReply) && input.includes(next)))
      } finally {
        if (runner.connected) runner.send('shutdown')
        const watchdog = setTimeout(() => runner.kill(), 5000).unref()
        try { await exited } finally { clearTimeout(watchdog) }
      }
      const inspected = new Repository(database, false, false, true, true, host, 'native-takeover')
      try {
        assert.partialDeepStrictEqual(inspected.nativeThread(archive), { nativeId: archive.id, supplier: 'selected' })
        assert.equal(inspected.nativeThread(peer), undefined)
        assert.deepEqual(inspected.peerTaskWebSessions(peer.id, owner), [archive])
        assert.equal(inspected.bindLegacyPeerTaskThreads(seal, [binding], true).alreadyBound, 1)
      } finally { inspected.close() }
    } finally {
      const closed = new Promise<void>(resolve => modelServer.close(() => resolve()))
      modelServer.closeAllConnections()
      await closed
    }
  })

test('migration preserves a registered session without a transcript and checks its source evidence', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-registered-stage-'))
  await withFixture(async (origin, harness) => {
    harness.updates.draft = true
    const candidate = join(root.path, 'draft')
    const stage = () => stageLegacyBatch(origin, token, [target], candidate, { includeOutbox: true })
    harness.updates.draftRegistered = false
    await assert.rejects(stage(), /未启动登记证据/)
    harness.updates.draftRegistered = true
    harness.updates.draftHasReceipt = true
    await assert.rejects(stage(), /已有投递回执/)
    harness.updates.draftHasReceipt = false
    harness.updates.draftStarts = true
    await assert.rejects(stage(), /历史在迁移期间变化/)
    assert.equal(existsSync(candidate), false)
    harness.updates.draftStarts = false
    assert.equal((await stage()).registeredWithoutTranscript, 1)
    const verified = await verifyLegacyHistory(candidate)
    assert.ok('registeredWithoutTranscript' in verified)
    assert.equal(verified.registeredWithoutTranscript, 1)
    assert.equal(verified.sessions, 1)
    assert.equal(verified.messages, 0)
  })
})

test('the final catalog rejects registration drift absent from the normalized overview', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-registration-drift-'))
  const candidate = join(root.path, 'draft')
  await withFixture(async (origin, harness) => {
    harness.updates.draft = true
    harness.updates.draftRegistrationExpiresAt = 3
    await assert.rejects(stageLegacyBatch(origin, token, [target], candidate, { includeOutbox: true }), /未启动登记证据/)
    assert.equal(harness.requests.filter(request => request === 'GET ' + path + '/sessions').length, 3)
    assert.equal(existsSync(candidate), false)
  })
})

test('stopped-copy verification checks final draft evidence even when the transcript still returns 404', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-stopped-registration-'))
  const candidate = join(root.path, 'draft')
  const copyId = 'd'.repeat(32)
  const delivery = { sha256: 'a'.repeat(64), copyId,
    sessions: new Map([['codex/' + target.id, { view: { items: [], migration: 3, manual_paused: false }, receipts: [] }]]) }
  await withFixture(async (origin, harness) => {
    Object.assign(harness.updates, { draft: true, completeCensus: true, mirror: 'stopped-copy', mirrorCopy: copyId })
    await stageLegacyBatch(origin, token, undefined, candidate, {
      includeOutbox: true, includeAllFolders: true, completeDirectory: true, deliverySource: async () => delivery,
    })
    const batch = await verifiedLegacyBatch(candidate, join(candidate, 'preview.sqlite'))
    await verifyStoppedLegacySource(origin, token, batch, delivery)
    harness.updates.draftRegistrationExpiresAt =
      harness.requests.filter(request => request === 'GET ' + path + '/sessions').length + 3
    await assert.rejects(verifyStoppedLegacySource(origin, token, batch, delivery), /未启动登记证据/)
  })
})

test('durable delivery stages against an old live API and rejects drift before sealing', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-delivery-stage-'))
  await withFixture(async (origin, harness) => {
    harness.updates.sealedOutbox = true
    const get = async (route: string) => {
      const response = await fetch(origin + path + route, { headers: { Authorization: 'Bearer ' + token } })
      assert.equal(response.status, 200)
      return response.json()
    }
    const route = `/outbox/${target.ai}/${target.id}`
    const view = await get(route)
    view.settings.permission_mode = 'danger-full-access'
    const receipts = {
      outbox: (await get(route + '/migration-receipts?source=outbox')).items,
      chat: (await get(route + '/migration-receipts?source=chat')).items,
    }
    harness.updates.oldDeliveryApi = true
    harness.requests.length = 0
    let reads = 0
    let drift: 'receipts' | 'name' | undefined
    const source: LegacyDeliverySource = (targets, node) => {
      const frames = [
        { type: 'header', format: 'lingnet-session-delivery-v1', node_id: 'legacy-node' },
        { type: 'session', ...target, view, receipts: drift === 'receipts' && reads === 1 ? { ...receipts, chat: [] } : receipts,
          manual_name: drift === 'name' && reads === 1 ? '新名称' : session.name },
        { type: 'end', sessions: 1 },
      ]
      reads++
      const stream = new Response(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n').body!
      return readLegacyDeliveryStream(stream, targets, node)
    }
    const candidate = join(root.path, 'batch')
    const stage = () => stageLegacyBatch(origin, token, [target], candidate, { includeOutbox: true, deliverySource: source })
    await assert.rejects(source([target], 'different-node'), /节点身份/)
    view.manual_paused = false
    await assert.rejects(stage(), /须先暂停/)
    assert.equal(harness.requests.some(request => request.endsWith('/messages')), false)
    view.manual_paused = true
    harness.updates.savedPermission = 'read-only'
    await assert.rejects(stage(), /权限与投递快照不一致/)
    harness.updates.settingsMissing = true
    reads = 0
    harness.updates.outboxUnpaused = true
    await assert.rejects(stage(), /在线发件箱与只读投递快照不一致/)
    assert.equal(existsSync(candidate), false)
    harness.updates.outboxUnpaused = false
    harness.updates.livePlan = 'running'
    await assert.rejects(stage(), /仍在排程/)
    harness.updates.livePlan = 'done'
    for (const change of ['receipts', 'name'] as const) {
      drift = change
      reads = 0
      await assert.rejects(stage(), /快照在迁移期间变化/)
      assert.equal(existsSync(candidate), false)
    }
    drift = undefined
    reads = 0
    assert.equal((await stage()).outboxItems, 3)
    assert.equal(reads, 2)
    assert.equal(harness.requests.some(request => request.includes('/migration-receipts')), false)
    const manifest = JSON.parse(readFileSync(join(candidate, 'legacy-history.json'), 'utf8'))
    assert.match(manifest.deliverySourceSha256, /^[a-f\d]{64}$/)
    assert.equal(manifest.sourceNode, 'legacy-node')
    assert.equal(manifest.sessions[0].receipts.count, 5)
    assert.equal(manifest.sessions[0].manualName, session.name)
    assert.equal(manifest.sessions[0].source.legacyPermissionMode, 'danger-full-access')
    await verifyLegacyHistory(candidate)
  })
})

test('complete stopped takeover resumes only fully proven queues and retains schedules and operator pauses', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-stopped-queue-resume-'))
  const copyId = 'a'.repeat(32)
  const host = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
  const later = { ...unpausedItem, id: 'stopped-waiting-next', request_id: 'stopped-request-next', text: '定时发送',
    not_before: Math.ceil(Date.now() / 1000) + 3600 }
  const branchItem = { ...unpausedItem, session_id: branch.id, id: 'stopped-branch-item', request_id: 'stopped-request-branch', steer: true }
  const branchLater = { ...later, session_id: branch.id, id: 'stopped-branch-later', request_id: 'stopped-request-branch-later' }
  const branchGuideNext = { ...branchItem, id: 'stopped-branch-guide-next', request_id: 'stopped-request-branch-guide-next',
    text: '第二条引导' }
  for (const alreadyAccepted of [false, true]) await withFixture(async (origin, fixture) => {
    const batch = join(root.path, 'batch-' + alreadyAccepted)
    const acl = join(root.path, 'acl-' + alreadyAccepted)
    const candidate = join(root.path, 'candidate-' + alreadyAccepted)
    const frozen: typeof fixture.updates.stoppedQueues = { [target.id]: { manual_paused: false, items: [unpausedItem, later] },
      [branch.id]: { manual_paused: !alreadyAccepted, items: [branchItem, branchLater, branchGuideNext] } }
    Object.assign(fixture.updates, { batch: true, completeCensus: true, stoppedUnpaused: true, stoppedQueues: frozen,
      mirror: 'stopped-copy', mirrorCopy: copyId, archiveAudience: 'codeyun', peerHistory: true })
    const source: LegacyDeliverySource = (targets, node) => {
      const frames = [{ type: 'header', format: 'lingnet-session-delivery-v1', node_id: node, copy_id: copyId },
        ...targets.map(ref => {
          const view = frozen[ref.id] ?? { manual_paused: ref.id === archive.id, items: [] }
          return { type: 'session', ...ref, view: { migration: 3, ...view,
            ...(ref.id === archive.id ? { operator_paused: false } : {}) },
          receipts: { outbox: view.items.map(item => ({ id: item.id, request_id: item.request_id,
            delivered: alreadyAccepted && item.id === branchLater.id ? true : null }))
            .sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))),
          chat: ref.id === target.id ? [{ id: 'legacy-first-request', request_id: 'legacy-first-request', delivered: true }] : [] } }
        }), { type: 'end', sessions: targets.length }]
      return readLegacyDeliveryStream(new Response(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n').body!, targets, node)
    }
    await stageLegacyBatch(origin, token, undefined, batch,
      { completeDirectory: true, includeAllFolders: true, includeOutbox: true, deliverySource: source, stoppedSource: true })
    await stageLegacyAcl(batch, acl, { target: host,
      accounts: ['owner-1', 'editor-2', 'reader-3'].map(id => ({ source: id, target: 'new-' + id })), superuserOnly: [] })
    const goals = { batch, legacyDir: batch, origin, token, stoppedDelivery: source, peerHistory: { origin, token } }
    const staged = await stageLegacyHostedTakeover(acl, candidate, true, [], {}, undefined, goals)
    const resumedOutbox = { sessions: alreadyAccepted ? 1 : 2, items: alreadyAccepted ? 2 : 5 }
    assert.deepEqual(staged.resumedOutbox, resumedOutbox)
    assert.partialDeepStrictEqual(staged.peerHistory, { nodeId: 'legacy-node', conversations: 1, messages: 3,
      files: 2, availableFiles: 1, missingFiles: 0, bytes: textFile.length })
    assert.partialDeepStrictEqual(await verifyLegacyHostedTakeover(candidate, { acl, batch, stoppedSource: { origin, token },
      stoppedDelivery: source }), { held: 5, resumedOutbox, peerHistory: staged.peerHistory })
    await activateLegacyHostedTakeover(candidate, host)
    const open = () => new Repository(join(candidate, 'native.sqlite'), false, false, true, true, host, 'native-takeover')
    const repo = open()
    let firstId: string
    try {
      const peers = new PeerMessages(repo.db).page('remote-node').items
      assert.deepEqual(peers.map(row => [row.id, row.direction, row.status, row.readAt]), [
        ['old-peer-text', 'in', 'received', (now + 1) * 1000],
        ['oldpeerfile001', 'in', 'received', (now + 1) * 1000],
        ['oldpeerpending01', 'out', 'unconfirmed', (now + 1) * 1000],
      ])
      const transfers = new PeerTransfers(repo.db, 'legacy-node')
      const received = transfers.download('oldpeerfile001')
      assert.deepEqual(Buffer.concat([...received.chunks]), textFile)
      assert.equal(received.location, oldPeerFilePath)
      assert.throws(() => transfers.download('oldpeerpending01'), { status: 404 })
      const editor = { id: 'new-editor-2', name: 'Editor', superuser: false }
      const reader = { id: 'new-reader-3', name: 'Reader', superuser: false }
      assert.deepEqual(repo.legacyBrowserSubmission(target, unpausedItem.id, editor), { accepted: true, archived: false })
      assert.deepEqual(repo.legacyBrowserSubmission(target, branchItem.id, editor), { accepted: false, archived: false })
      assert.throws(() => repo.legacyBrowserSubmission(target, 'browser-only', reader), { status: 403 })
      assert.throws(() => repo.legacyBrowserSubmission(target, unpausedItem.id, { ...reader, id: 'outside' }), { status: 404 })
      const draft = { ai: target.ai, id: 'legacy-draft-first' }
      assert.deepEqual(repo.legacyBrowserDraftReceipt(draft, 'legacy-first-request', editor), target)
      assert.throws(() => repo.legacyBrowserDraftReceipt(draft, 'legacy-first-request', { ...reader, id: 'outside' }), { status: 404 })
      const view = repo.conversation(target)
      assert.equal(view.queuePaused, false)
      assert.deepEqual(view.queue.map(item => [item.text, item.state, item.notBefore]), [
        [unpausedItem.text, 'pending', undefined], [later.text, 'pending', later.not_before * 1000],
      ])
      assert.equal(repo.conversation(branch).queuePaused, true)
      assert.deepEqual(repo.conversation(branch).queue.map(item => item.state),
        alreadyAccepted ? ['uncertain', 'uncertain', 'uncertain'] : ['pending', 'pending', 'pending'])
      if (!alreadyAccepted) {
        const guides = repo.conversation(branch).queue.filter(item => item.priorityGuide)
        assert.deepEqual(guides.map(item => item.text), [branchItem.text, branchGuideNext.text])
        for (const guide of guides) {
          assert.equal(repo.claim()?.item.id, guide.id)
          assert.equal(repo.claim(Date.now(), [keyOf(target)]), undefined, 'the next guide waits for the current one')
          repo.settle(branch, guide.id, { text: '引导完成', model: 'fixture', nativeId: 'branch-native' })
        }
        assert.equal(repo.conversation(branch).queuePaused, true)
        assert.deepEqual(repo.conversation(branch).queue.map(item => item.text), [branchLater.text])
      }
      firstId = view.queue[0]!.id
      const decision = repo.deliveryDecisions(target).find(row => row.item === firstId)
      assert.partialDeepStrictEqual(decision, { decision: 'restore-queue', sourceItem: unpausedItem.id,
        sourceRequest: unpausedItem.request_id })
      assert.equal(repo.claim()?.item.id, firstId)
      repo.settle(target, firstId, { text: '只结算一次', model: 'fixture', nativeId: 'new-thread' })
      assert.equal(repo.claim(), undefined)
      const targetDraft = { draft: { ...draft, folder: view.session.folder, parent: target } }
      const model = { requested: 'fixture', allowed: ['fixture'], allowedEfforts: ['medium', 'high'], draftEffort: 'high',
        legacyDraftPermission: 'read-only', requestedCwd: 'D:/project',
        draftTitle: { name: '一代待发草稿名称', revision: 1 },
        resolveCwd: (cwd: string) => cwd }
      assert.equal(repo.legacyBrowserDraftReceipt(draft, 'fresh-first', editor), null)
      const created = repo.submit('fresh-first', targetDraft, '待发首条', [], editor, model)
      assert.equal(created.name, '一代待发草稿名称')
      assert.equal(created.cwd, 'D:/project')
      assert.equal(created.model, 'fixture')
      assert.equal(created.effort, 'high')
      assert.deepEqual(created.parent, target)
      assert.equal(repo.hostedLegacyPermission(draft), 'read-only')
      assert.deepEqual(repo.legacyBrowserDraftReceipt(draft, 'fresh-first', editor), draft)
      assert.equal(repo.submit('fresh-first', targetDraft, '待发首条', [], editor, model).id, draft.id)
      assert.throws(() => repo.submit('fresh-first', targetDraft, '待发首条', [], editor,
        { ...model, legacyDraftPermission: 'danger-full-access' }), { status: 409 })
      assert.equal(repo.conversation(draft).queue.length, 1)
      repo.setQueuePaused(draft, true, editor)
    } finally { repo.close() }
    const restarted = open()
    try {
      assert.equal(restarted.conversation(target).queue.length, 1)
      assert.equal(restarted.conversation(target).messages.filter(message => message.id === firstId).length, 1)
      assert.equal(restarted.deliveryDecisions(target).filter(row => row.item === firstId).length, 1)
      assert.equal(restarted.claim(), undefined)
      assert.equal(restarted.claim(later.not_before * 1000 - 1), undefined)
      const running = restarted.claim(later.not_before * 1000)
      assert.equal(running?.item.text, later.text)
      const editor = { id: 'new-editor-2', name: 'Editor', superuser: false }
      assert.deepEqual(restarted.legacyBrowserSubmission(target, 'browser-only', editor), { accepted: false, archived: false })
      restarted.submit('browser-only', { session: target }, '提交已收但响应丢失', [], editor)
      assert.deepEqual(restarted.legacyBrowserSubmission(target, 'browser-only', editor), { accepted: true, archived: false })
      restarted.setQueuePaused(target, true, editor)
      const approved = restarted.conversation(target).session
      const guide = (id: string) => restarted.submit(id, { session: target }, '先执行这条引导', [], editor,
        { allowed: approved.model ? [approved.model] : [], allowedEfforts: ['low', 'medium', 'high'], legacyBrowserGuide: true })
      guide('browser-guide')
      assert.deepEqual(restarted.legacyBrowserSubmission(target, 'browser-guide', editor), { accepted: true, archived: false })
      guide('browser-guide-next')
      assert.deepEqual(restarted.legacyBrowserSubmission(target, 'browser-guide-next', editor), { accepted: true, archived: false })
      assert.equal(restarted.claim(), undefined, 'does not touch the running turn')
      restarted.settle(target, running!.item.id, { text: '原轮完成', model: 'fixture', nativeId: 'new-thread' })
      assert.equal(restarted.claim()?.item.id, 'browser-guide')
      restarted.settle(target, 'browser-guide', { text: '引导完成', model: 'fixture', nativeId: 'new-thread' })
      guide('browser-guide')
      assert.equal(restarted.claim()?.item.id, 'browser-guide-next')
      restarted.settle(target, 'browser-guide-next', { text: '下一条引导完成', model: 'fixture', nativeId: 'new-thread' })
      assert.equal(restarted.claim(), undefined)
      assert.equal(restarted.conversation(target).queuePaused, true)
      assert.deepEqual(restarted.conversation(target).queue.map(row => row.id), ['browser-only'])

      restarted.submit('interrupted-guide', { session: target }, '只发这条引导', [], editor)
      assert.throws(() => restarted.guideInterruptedTurn(target, 'interrupted-guide', editor), { status: 409 })
      const checkpoint = { runId: 'legacy-interrupted', status: 'interrupted', nativeId: 'new-thread', delivered: true }
      restarted.db.prepare('INSERT INTO legacy_turn_checkpoints VALUES (?,?)').run(keyOf(target),
        JSON.stringify({ checkpoint, plan: { action: 'hold' }, attachments: [] }))
      restarted.archive(target, editor)
      assert.equal(restarted.canGuideInterruptedTurn(target), true)
      assert.equal(restarted.claim(), undefined)
      restarted.guideInterruptedTurn(target, 'interrupted-guide', editor)
      restarted.guideInterruptedTurn(target, 'interrupted-guide', editor)
      const continuation = restarted.claim()!
      assert.equal(continuation.item.id, 'interrupted-guide')
      assert.equal(continuation.attempt?.nativeId, 'new-thread')
      restarted.settle(target, 'interrupted-guide', { text: '引导已完成', model: 'fixture', nativeId: 'new-thread' })
      const remaining = restarted.conversation(target)
      assert.equal(remaining.session.archived, true)
      assert.equal(remaining.hasLegacyCheckpoint, true)
      assert.equal(remaining.queuePaused, true)
      assert.deepEqual(remaining.queue.map(row => row.id), ['browser-only'])
      assert.equal(restarted.claim(), undefined)
    } finally { restarted.close() }
  })
})

test('paused legacy outbox is sealed with order, files, controls and queued comments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-outbox-stage-'))
  const source = join(root, 'batch')
  const acl = join(root, 'acl')
  const rehearsal = join(root, 'write')
  try {
    await withFixture(async (origin, harness) => {
      harness.updates.sealedOutbox = true
      harness.updates.outboxUnpaused = true
      await assert.rejects(stageLegacyBatch(origin, token, [target], source, { includeOutbox: true }), /须先暂停/)
      harness.updates.outboxUnpaused = false
      harness.updates.outboxFileChanged = true
      await assert.rejects(stageLegacyBatch(origin, token, [target], source, { includeOutbox: true }), /排队或续流附件在迁移期间变化/)
      assert.equal(existsSync(source), false)
      harness.updates.outboxFileChanged = false
      await assert.rejects(stageLegacyBatch(origin, token, [target], source), /待投递/)
      const result = await stageLegacyBatch(origin, token, [target], source, { includeOutbox: true })
      assert.equal(result.outboxItems, 3)
      const verified = await verifyLegacyHistory(source)
      assert.ok('outboxItems' in verified)
      assert.equal(verified.outboxItems, 3)
      assert.ok(harness.requests.every(request => request.startsWith('GET ')))
    })
    const original = join(source, 'preview.sqlite')
    assert.throws(() => new Repository(original), /只允许用恢复预览/)
    const issuer = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
    await stageLegacyAcl(source, acl, { target: issuer, accounts: [
      { source: 'owner-1', target: 'A' }, { source: 'editor-2', target: 'B' }, { source: 'reader-3', target: 'C' },
    ], superuserOnly: [] })
    const oldAclBytes = readFileSync(join(acl, 'preview.sqlite'))
    const staged = await execute(process.execPath, [cli, 'stage-legacy-write-rehearsal', acl, rehearsal], { windowsHide: true })
    assert.deepEqual(JSON.parse(staged.stdout), { mode: 'write-rehearsal', issuer: 'codeyun', sessions: 1, reservations: 7 })
    assert.deepEqual(readFileSync(join(acl, 'preview.sqlite')), oldAclBytes)
    const copy = join(rehearsal, 'preview.sqlite')
    assert.throws(() => new Repository(copy, false, false, false, true), /恢复预览/)
    assert.throws(() => new Repository(copy, false, false, true, true, issuer, true), /匹配的隔离预演/)
    assert.throws(() => new Repository(copy, false, false, false, true, { ...issuer, issuer: 'codehub' }, true), /匹配的写入演练/)
    const write = new Repository(copy, false, false, false, true, issuer, true)
    try {
      const editor = { id: 'B', name: 'Editor', superuser: false }
      for (const old of ['completed', 'legacy-chat-removed', 'original-request', 'old-request', 'waiting']) {
        assert.throws(() => write.submit(old, { session: target }, '提交不得重放', [], editor), /已有旧版投递回执/)
      }
      assert.throws(() => write.addQueueControl(target, 'pause-source', { kind: 'pause', resumeAt: null }, undefined, editor), /已有旧版投递回执/)
      assert.throws(() => write.submit('completed', { session: target }, '无权限', [],
        { ...editor, id: 'outside' }), /会话不存在/)
      write.submit('new-rehearsal', { session: target }, '新消息可入队', [], editor)
      write.setQueuePaused(target, false, editor)
      assert.equal(write.claim(), undefined)
      assert.equal(write.applyNextQueueControl(), undefined)
      assert.equal(write.conversation(target, editor).queue.at(-1)?.id, 'new-rehearsal')
    } finally { write.close() }
    const repo = new Repository(join(acl, 'preview.sqlite'), false, true, false, true, issuer)
    try {
      const reader = { id: 'C', name: 'Reader', superuser: false }
      const view = repo.conversation(target, reader)
      assert.equal(view.queuePaused, true)
      const checkpoint = repo.legacyCheckpoint(target, reader)
      assert.equal(checkpoint.checkpoint.runId, 'old-run')
      assert.equal(checkpoint.checkpoint.handoffs, 2)
      const { previewPrompt, ...plan } = checkpoint.plan
      assert.deepEqual(plan, { action: 'continue-thread', reason: '旧版已确认接收，可演练继续原线程',
        nativeId: target.id, includeOriginal: false, includeAttachments: false })
      assert.match(previewPrompt!, /^继续完成原始请求/)
      assert.equal(previewPrompt!.includes(checkpoint.checkpoint.prompt), false)
      assert.deepEqual(Buffer.from(repo.attachment(checkpoint.attachments[0]!.id, reader)!.bytes), textFile)
      assert.throws(() => repo.legacyCheckpoint(target, { ...reader, id: 'outside' }), /不存在/)
      assert.deepEqual(view.legacyOutbox?.recovery, { pending: false, attempts: 5, retryAt: (now + 60) * 1000 })
      assert.deepEqual(view.queue.map(item => [item.legacy?.id, item.state]), [
        ['waiting', 'uncertain'], ['pause-source', 'uncertain'], ['model-source', 'uncertain'],
      ])
      assert.equal(view.queue[0]?.deliveryEvidence, undefined)
      assert.equal(view.queue[0]?.legacy?.requestId, 'old-request')
      assert.equal(view.queue[0]?.notBefore, (now + 120) * 1000)
      assert.deepEqual(view.queue[1]?.control, { kind: 'pause', resumeAt: (now + 180) * 1000 })
      assert.deepEqual(view.queue[2]?.legacy?.control, { resource: 'source-provider', effort: 'low' })
      assert.equal(repo.listComments(target, view.queue[0]!.id, 0, reader).items[0]?.remark, '保留批注')
      const file = view.queue[0]!.attachments![0]!
      assert.deepEqual(Buffer.from(repo.attachment(file.id, reader)!.bytes), textFile)
      assert.equal(repo.attachment(file.id, { ...reader, id: 'outside' }), undefined)
    } finally { repo.close() }
  } finally {
    for (const folder of [source, acl, rehearsal]) if (existsSync(folder)) {
      for (const name of ['preview.sqlite', 'legacy-acl.json', 'legacy-history.json', 'legacy-write.json']) {
        const file = join(folder, name)
        if (existsSync(file)) unlinkSync(file)
      }
      rmdirSync(folder)
    }
    rmdirSync(root)
  }
})

test('continuation planning preserves deliberate stop and distinguishes accepted, handoff and unverified tasks', () => {
  const evidence: LegacyCheckpoint = { runId: 'old-run', status: 'failed', startedAt: now * 1000, nativeId: target.id,
    outboxId: 'awaited', delivered: false, recoveryDelivered: false, pendingHandoff: false, retryOriginal: false,
    resumeRequested: false, awaitingEvidence: false, handoffs: 0, prompt: '原请求', options: {} }
  const plan = (changes: Partial<LegacyCheckpoint>) => planLegacyContinuation(target, { ...evidence, ...changes }, [], true)
  assert.equal(plan({}).action, 'hold')
  assert.equal(plan({ retryOriginal: true, awaitingEvidence: true }).action, 'hold')
  assert.equal(plan({ delivered: true, status: 'interrupted' }).action, 'hold')
  assert.equal(plan({ delivered: true, nativeId: 'different-thread' }).action, 'hold')
  assert.equal(plan({ pendingHandoff: true, delivered: true }).action, 'new-thread')
  assert.equal(plan({ pendingHandoff: true, delivered: true }).includeAttachments, true)
  assert.equal(plan({ retryOriginal: true }).action, 'retry-original')
  assert.equal(plan({ delivered: true, retryOriginal: true }).action, 'hold')
  const accepted = planLegacyContinuation(target, evidence, [{ id: 'awaited', source: 'outbox', requestId: null, delivered: true }], true)
  assert.equal(accepted.action, 'continue-thread')
  assert.equal(accepted.includeOriginal, false)
  assert.equal(accepted.includeAttachments, false)
  assert.match(legacyAttemptInput('new-thread', evidence, '已完成检查').prompt, /已完成检查[\s\S]*原请求/)
})

test('the real stopped terminal exporter and candidate reader preserve original payload bytes and scope', {
  skip: !legacyRoot || !legacyPython,
}, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-real-terminal-stage-'))
  const stopped = join(scratch.path, 'stopped')
  const fixture = `
import json
import sys
from pathlib import Path
from lingnet.feedback import Feedback
from lingnet.migration_copy import stage_migration_copy
from lingnet.store import Store
base = Path(sys.argv[1])
source = base / 'source'
source.mkdir()
(source / 'node.json').write_text('{"node_id":"real-terminal-fixture"}')
(source / 'uploads').mkdir()
image = source / 'uploads' / 'original.gif'
data = b'GIF89a original test bytes'
image.write_bytes(data)
store = Store(source / 'lingnet.db')
Feedback(source / 'feedback.db')
store.add_outbox(id='original-item', request_id='original-request', ai='claude-code', session_id='old-thread',
                 channel='terminal', text='[Image #3]', attachments=[{'path': str(image), 'name': 'original.gif',
                 'media_type': 'image/gif', 'size': len(data), 'tag': '[Image #3]'}])
store.move_outbox('claude-code', 'old-thread', 'current-thread', 451)
print(json.dumps(stage_migration_copy(source, base / 'stopped', mode='stopped-copy')))
`
  const { stdout } = await execute(legacyPython!, ['-I', '-c', fixture, scratch.path], {
    windowsHide: true, timeout: 12_000,
  })
  const { copy_id: copyId } = JSON.parse(stdout)
  const read = legacyTerminalSource(legacyPython!, stopped)
  const snapshot = await read('real-terminal-fixture', copyId)
  assert.partialDeepStrictEqual(snapshot.seal, { items: 1, waitingReview: 0 })
  assert.partialDeepStrictEqual(snapshot.items[0], { row: { id: 'original-item', session_id: 'current-thread' },
    receipt: { session_id: 'old-thread', request_id: 'original-request' }, delivery: null })
  assert.deepEqual(Buffer.from(String(snapshot.items[0]?.images[0]?.base64), 'base64'), Buffer.from('GIF89a original test bytes'))
  await assert.rejects(read('real-terminal-fixture', '0'.repeat(32)), /终端队列快照内容或顺序无效/)
})

test('batch CLI migrates comments from the real legacy admin router and native history', {
  skip: !legacyRoot || !legacyPython, timeout: 25_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-real-legacy-stage-'))
  const candidate = join(root, 'candidate')
  const selection = join(root, 'selection.json')
  const adminToken = 'lna_isolated-legacy-migration-fixture'
  const source = { ai: 'codex', id: '11111111-2222-3333-4444-555555555555' } as const
  const server = spawn(legacyPython!, ['tests/peer-legacy-fixture.py', 'serve-history'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacyRoot, PYTHONUTF8: '1', LINGNET_FIXTURE_ADMIN_TOKEN: adminToken },
  })
  const exited = once(server, 'close')
  try {
    const origin = await listening(server)
    const category = await fetch(origin + path + '/feedback/categories', {
      method: 'POST', headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '旧版专项', description: '真实迁移验收' }),
    })
    assert.equal(category.status, 200, await category.clone().text())
    const createdCategory = await category.json()
    const disabled = await fetch(origin + path + '/feedback/categories/' + createdCategory.key, {
      method: 'PUT', headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    })
    assert.equal(disabled.status, 200, await disabled.clone().text())
    const response = await fetch(origin + path + '/feedback', {
      method: 'POST', headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ai: source.ai, session_id: source.id, message_id: 'fixture-answer', remark: '验收备注', tag: '中文标签',
        comment_type: 'dislike', feedback_scope: 'personal', categories: ['wrong-result'], comment: '复现差异', expected: '保留原始用量',
        derived: ['skill:fixture'] }),
    })
    assert.equal(response.status, 200, await response.clone().text())
    const { item } = await response.json()
    const starred = await fetch(origin + path + '/favorites', {
      method: 'POST', headers: { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ai: source.ai, session_id: source.id, message_id: 'fixture-question' }),
    })
    assert.equal(starred.status, 200, await starred.clone().text())
    const oldFavorite = await starred.json()
    const ids = await fetch(origin + path + '/favorites?' + new URLSearchParams({ ai: source.ai, session_id: source.id }),
      { headers: { Authorization: 'Bearer ' + adminToken } })
    assert.equal(ids.status, 200)
    assert.deepEqual(await ids.json(), ['fixture-question'])
    const outbox = origin + path + '/outbox/codex/' + source.id
    const headers = { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' }
    const settings = await fetch(origin + path + '/chat/codex/sessions/' + source.id + '/settings', {
      method: 'PUT', headers, body: JSON.stringify({ model: 'fixture-model', effort: 'high' }),
    })
    assert.equal(settings.status, 200, await settings.clone().text())
    const barrier = await fetch(outbox + '/controls', { method: 'POST', headers, body: JSON.stringify({
      id: 'real-legacy-pause', kind: 'pause', control: { resume_at: 0 },
    }) })
    assert.equal(barrier.status, 200, await barrier.clone().text())
    const paused = await fetch(outbox + '/paused', { method: 'PUT', headers, body: JSON.stringify({ paused: true }) })
    assert.equal(paused.status, 200, await paused.clone().text())
    const queued = await fetch(outbox, { method: 'POST', headers, body: JSON.stringify({
      channel: 'chat', id: 'legacy-queued-real', text: '真实待发迁移测试', options: { model: 'fixture-model' },
    }) })
    assert.equal(queued.status, 200, await queued.clone().text())
    const queuedComment = await fetch(outbox + '/legacy-queued-real/comments', { method: 'POST', headers,
      body: JSON.stringify({ remark: '真实待发批注', tag: '保留' }) })
    assert.equal(queuedComment.status, 200, await queuedComment.clone().text())
    const reset = await fetch(outbox + '/controls', { method: 'POST', headers, body: JSON.stringify({
      id: 'real-legacy-model-reset', kind: 'model', control: { model: '', effort: '' },
    }) })
    assert.equal(reset.status, 200, await reset.clone().text())
    const deletedItem = 'legacy-removed-real'
    const added = await fetch(outbox, { method: 'POST', headers, body: JSON.stringify({
      channel: 'chat', id: deletedItem, text: '应由旧回执去重的取消项',
    }) })
    assert.equal(added.status, 200)
    assert.equal((await fetch(outbox + '/' + deletedItem, { method: 'DELETE', headers })).status, 200)
    const receiptPage = await fetch(outbox + '/migration-receipts?source=outbox&limit=1', { headers })
    const firstReceipt = await receiptPage.json()
    assert.equal(firstReceipt.next_after, firstReceipt.items[0].id)
    const later = await fetch(outbox + '/migration-receipts?source=outbox&after=' + encodeURIComponent(firstReceipt.next_after), { headers })
    const entries = (await later.json()).items
    assert.ok(entries.some((entry: { id: string }) => entry.id === deletedItem))
    assert.ok(entries.every((entry: Record<string, unknown>) => !('text' in entry)))
    const queuedReceipt = [...firstReceipt.items, ...entries].find(entry => entry.id === 'legacy-queued-real')
    assert.equal(typeof queuedReceipt?.request_id, 'string')
    assert.equal(queuedReceipt.delivered, null)
    writeFileSync(selection, JSON.stringify([source]))
    const staged = await execute(process.execPath, [cli, 'stage-legacy-batch', selection, candidate, '--include-outbox'], {
      windowsHide: true, timeout: 12_000, env: { ...process.env, LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: adminToken },
    })
    assert.deepEqual(JSON.parse(staged.stdout), { mode: 'recovery', sessions: 1, messages: 2, attachments: 0, sourceRecords: 2, comments: 1, favorites: 1, outboxItems: 3 })
    const repo = new Repository(join(candidate, 'preview.sqlite'), false, true)
    try {
      const importedCategory = repo.feedbackTaxonomy().categories.find(row => row.key === createdCategory.key)
      assert.equal(importedCategory?.label, '旧版专项')
      assert.equal(importedCategory?.description, '真实迁移验收')
      assert.equal(importedCategory?.archived, true)
      const stagedConversation = repo.conversation(source)
      assert.equal(stagedConversation.session.effort, 'high')
      assert.equal(stagedConversation.session.model, 'fixture-model')
      assert.equal(repo.legacyReceiptCoverage(), true)
      assert.equal(stagedConversation.legacyOutbox?.hasDeliveryMetadata, true)
      const stopped = repo.legacyCheckpoint(source)
      assert.equal(stopped.checkpoint.runId, 'fixture-stopped-run')
      assert.equal(stopped.checkpoint.prompt, '旧版暂停任务')
      assert.equal(stopped.plan.action, 'hold')
      assert.equal(stagedConversation.legacyOutbox?.settings.model, 'fixture-model')
      assert.equal(stagedConversation.queue[0]?.control?.kind, 'pause')
      const capturedQueue = stagedConversation.queue[1]!
      assert.equal(capturedQueue.legacy?.id, 'legacy-queued-real')
      assert.equal(capturedQueue.legacy?.requestId, queuedReceipt.request_id)
      assert.deepEqual(stagedConversation.queue[2]?.control, { kind: 'model', model: null, effort: null })
      assert.equal(repo.listComments(source, capturedQueue.id).items[0]?.remark, '真实待发批注')
      const id = repo.legacyMessageId(source, 'fixture-answer')!
      const comment = repo.listComments(source, id).items[0]
      assert.equal(comment?.remark, item.remark)
      assert.equal(comment?.tag, item.tag)
      assert.equal(comment?.createdAt, Math.round(item.created_at * 1000))
      assert.deepEqual(comment?.feedback, { rating: 'down', kind: 'dislike', scope: 'personal', categories: ['wrong-result'],
        categoryLabels: { 'wrong-result': '结果错误' }, comment: '复现差异', expected: '保留原始用量', derived: ['skill:fixture'] })
      assert.equal(repo.listCollection({ kind: 'comment' }, 0).items[0]?.at, Math.round(item.updated_at * 1000))
      assert.deepEqual(repo.feedbackSnapshot(source, id, comment!.id), item.snapshot)
      const favorite = repo.listCollection({ kind: 'favorite' }, 0).items[0]
      assert.equal(favorite?.message, repo.legacyMessageId(source, 'fixture-question'))
      assert.equal(favorite?.at, Math.round(oldFavorite.created_at * 1000))
    } finally { repo.close() }
  } finally {
    server.stdin.end()
    const watchdog = setTimeout(() => server.kill(), 4000).unref()
    try { await exited } finally {
      clearTimeout(watchdog)
      for (const file of [selection, join(candidate, 'preview.sqlite'), join(candidate, 'legacy-history.json')]) {
        if (existsSync(file)) unlinkSync(file)
      }
      if (existsSync(candidate)) rmdirSync(candidate)
      rmdirSync(root)
    }
    assert.equal(server.exitCode, 0, 'legacy fixture must close and clean its scratch directory')
  }
})

test('ACL staging CLI binds a separate read-only copy to its declared host, without modifying the batch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-acl-stage-'))
  const source = join(root, 'batch')
  const candidate = join(root, 'acl-view')
  const mapping = join(root, 'mapping.json')
  const targetHost = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
  const map = { target: targetHost, accounts: [
    { source: 'owner-1', target: 'A' }, { source: 'editor-2', target: 'B' }, { source: 'reader-3', target: 'C' },
  ], superuserOnly: ['history'] }
  writeFileSync(mapping, JSON.stringify(map))
  try {
    await withFixture(async (origin, fixture) => {
      fixture.updates.batch = true
      await stageLegacyBatch(origin, token, [branch, archive, target], source)
    })
    const original = readFileSync(join(source, 'preview.sqlite'))
    await assert.rejects(stageLegacyAcl(source, candidate, { ...map, accounts: map.accounts.slice(0, 2) }), /缺少明确映射/)
    assert.equal(existsSync(candidate), false)
    await assert.rejects(stageLegacyAcl(source, candidate, { ...map, superuserOnly: [] }), /仅超管可见/)
    assert.equal(existsSync(candidate), false)
    await assert.rejects(stageLegacyAcl(source, candidate, { ...map, accounts: [
      ...map.accounts, { source: 'different', target: 'A' },
    ] }), /一对一/)
    const staged = await execute(process.execPath, [cli, 'stage-legacy-acl', source, mapping, candidate], { windowsHide: true })
    assert.deepEqual(JSON.parse(staged.stdout), { mode: 'acl-rehearsal', issuer: 'codeyun', sessions: 3, folders: 2, accounts: 3, superuserOnly: 1 })
    assert.deepEqual(readFileSync(join(source, 'preview.sqlite')), original)
    assert.deepEqual(await verifyLegacyHistory(source), { verified: true, sessions: 3, messages: 6, attachments: 2, comments: 4, favorites: 2 })
    assert.deepEqual(await verifyLegacyAcl(candidate), { verified: true, issuer: 'codeyun', sessions: 3, folders: 2 })
    const missingReceipts = join(root, 'write-refused')
    await assert.rejects(stageLegacyWriteRehearsal(candidate, missingReceipts), /完整采集/)
    assert.equal(existsSync(missingReceipts), false)
    const copy = join(candidate, 'preview.sqlite')
    assert.throws(() => new Repository(copy, false, true), /匿名恢复/)
    assert.throws(() => new Repository(copy, false, false, false, true), /只允许用恢复预览/)
    assert.throws(() => new Repository(copy, false, true, false, true, { ...targetHost, issuer: 'codehub' }), /核验端点不匹配/)
    assert.throws(() => new Repository(copy, false, true, false, true, { ...targetHost, origin: 'http://127.0.0.1:19375' }), /核验端点不匹配/)
    const repo = new Repository(copy, false, true, false, true, targetHost)
    try {
      const manager = { id: 'A', name: 'New manager', superuser: false }
      const role = (id: string) => repo.overview(true, { id, name: id, superuser: false }).folders[0]?.permission
      assert.deepEqual(repo.folderPermissions('source', manager).permissions, { manage: ['A'], edit: ['B'], read: ['C'] })
      assert.deepEqual(['A', 'B', 'C', 'reader-3', 'outside'].map(role), ['manage', 'edit', 'read', undefined, undefined])
      const migratedMessage = repo.legacyMessageId(branch, 'old-question')!
      const reader = { id: 'C', name: 'New reader', superuser: false }
      assert.equal(repo.listComments(branch, migratedMessage, 0, reader).items.find(item => !item.feedback)?.remark, '子项评论')
      assert.equal(repo.listCollection({ kind: 'favorite' }, 0, reader).items.length, 2)
      assert.deepEqual(repo.listCollection({}, 0, { ...reader, id: 'outside' }).items, [])
      assert.throws(() => repo.listComments(branch, migratedMessage, 0, { ...reader, id: 'reader-3' }))
      assert.equal(repo.canReadSession(archive, manager), false)
      assert.equal(repo.canReadSession(archive, { ...manager, superuser: true }), true)
    } finally { repo.close() }
  } finally {
    for (const folder of [source, candidate]) if (existsSync(folder)) {
      for (const name of ['preview.sqlite', 'legacy-acl.json', 'legacy-history.json']) {
        const file = join(folder, name)
        if (existsSync(file)) unlinkSync(file)
      }
      rmdirSync(folder)
    }
    unlinkSync(mapping)
    rmdirSync(root)
  }
})

test('ACL staging preserves verified default management and keeps explicit empty permissions closed', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-default-acl-'))
  const host = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
  const plan = { target: host, accounts: [{ source: 'owner-1', target: 'mapped-owner' }], superuserOnly: [] }
  const ordinary = { id: 'ordinary', name: 'Ordinary', superuser: false }
  await withFixture(async (origin, fixture) => {
    for (const mode of ['default', 'empty', 'unbound'] as const) {
      fixture.updates.aclMode = mode
      const source = join(root.path, mode)
      await stageLegacyBatch(origin, token, [target], source)
      const candidate = join(root.path, mode + '-acl')
      if (mode === 'unbound') {
        await assert.rejects(stageLegacyAcl(source, candidate, plan), /须明确设为仅超管可见/)
        continue
      }
      await stageLegacyAcl(source, candidate, plan)
      assert.equal((await verifyLegacyAcl(candidate)).verified, true)
      const repo = new Repository(join(candidate, 'preview.sqlite'), false, true, false, true, host)
      try {
        assert.equal(repo.canReadSession(target, ordinary), mode === 'default')
        assert.equal(repo.overview(true, ordinary).folders[0]?.permission, mode === 'default' ? 'manage' : undefined)
        assert.equal(repo.folderPermissions('source', { ...ordinary, superuser: true }).owner, 'mapped-owner')
      } finally { repo.close() }
      if (mode === 'default') {
        const codehub = { ...host, issuer: 'codehub' as const }
        const hubCandidate = join(root.path, 'hub-acl')
        await stageLegacyAcl(source, hubCandidate, { ...plan, target: codehub })
        const hub = new Repository(join(hubCandidate, 'preview.sqlite'), false, true, false, true, codehub)
        try { assert.equal(hub.canReadSession(target, ordinary), false) }
        finally { hub.close() }
      }
    }
  })
})

test('folder directory staging can seal permissions without importing conversation histories', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-folder-stage-'))
  const source = join(root.path, 'folders')
  const candidate = join(root.path, 'acl')
  const host = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19373/identity', origin: 'http://127.0.0.1:19374' } as const
  await withFixture(async (origin, fixture) => {
    fixture.updates.aclMode = 'default'
    assert.deepEqual(await stageLegacyFolders(origin, token, source), {
      mode: 'recovery', directoryOnly: true, folders: 1, sessions: 0,
    })
    assert.deepEqual(await verifyLegacyHistory(source), {
      verified: true, directoryOnly: true, folders: 1, sessions: 0, messages: 0, attachments: 0,
    })
    await stageLegacyAcl(source, candidate, { target: host, accounts: [{ source: 'owner-1', target: 'owner' }], superuserOnly: [] })
    assert.equal((await verifyLegacyAcl(candidate)).folders, 1)
    const candidateFile = join(candidate, 'preview.sqlite')
    const repo = new Repository(candidateFile, false, true, false, true, host)
    const digest = String(repo.legacyBatchEvidence())
    try {
      const view = repo.overview(true, { id: 'ordinary', name: 'Ordinary', superuser: false })
      assert.equal(view.sessions.length, 0)
      assert.equal(view.folders[0]?.permission, 'manage')
      assert.equal(view.folders[0]?.sort, 'updated-desc')
    } finally { repo.close() }
    assert.throws(() => Repository.sealLegacyWriteRehearsal(candidateFile, host, digest), /完整采集/)
    await assert.rejects(stageLegacyWriteRehearsal(candidate, join(root.path, 'write')), /不含会话投递回执/)
  })
  await withFixture(async (origin, fixture) => {
    fixture.updates.aclChanged = true
    const changed = join(root.path, 'changed')
    await assert.rejects(stageLegacyFolders(origin, token, changed), /迁移期间变化/)
    assert.equal(existsSync(changed), false)
  })
  await withFixture(async (origin, fixture) => {
    fixture.updates.aclMode = 'default'
    fixture.updates.emptyFolder = true
    const mixed = join(root.path, 'mixed')
    const mixedAcl = join(root.path, 'mixed-acl')
    await stageLegacyBatch(origin, token, [target], mixed, { includeAllFolders: true })
    assert.deepEqual(JSON.parse(readFileSync(join(mixed, 'legacy-history.json'), 'utf8')).fullWebFolders, ['source', 'empty'])
    await stageLegacyAcl(mixed, mixedAcl, { target: host, accounts: [{ source: 'owner-1', target: 'owner' }], superuserOnly: [] })
    const verified = await verifyLegacyAcl(mixedAcl)
    assert.equal(verified.folders, 2)
    assert.equal(verified.sessions, 1)
  })
})

test('ACL target audit checks actual account status and blocks candidate staging on inaccessible mappings', async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-target-audit-'))
  const source = join(root.path, 'batch')
  const candidate = join(root.path, 'acl')
  const mapping = join(root.path, 'mapping.json')
  const roles = { active: true, preview: true, canonical: true, superuser: false }
  const rows = new Map<string, object>([
    ['1', { exists: true, ...roles, superuser: true }],
    ['2', { exists: true, ...roles, active: false, preview: false, canonical: false }],
    ['3', { exists: false }],
  ])
  const requests = new Set<string>()
  let issuer = 'codehub'
  const host = createServer((req, res) => {
    requests.add(req.method ?? '')
    if (req.headers.authorization !== 'Bearer target-admin-fixture') return res.writeHead(403).end()
    const id = /^\/preview-identity\/accounts\/([123])$/.exec(req.url ?? '')?.[1]
    if (!id) return res.writeHead(404).end()
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ issuer, id, ...rows.get(id) }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  try {
    const address = host.address()
    assert.ok(address && typeof address !== 'string')
    const origin = 'http://127.0.0.1:' + address.port
    const plan = { target: { issuer: 'codehub', verifier: origin + '/preview-identity', origin },
      accounts: [{ source: 'owner-1', target: '1' }, { source: 'editor-2', target: '2' }, { source: 'reader-3', target: '3' }],
      superuserOnly: ['history'] }
    await withFixture(async (url, fixture) => {
      fixture.updates.batch = true
      await stageLegacyBatch(url, token, [branch, archive, target], source)
    })
    writeFileSync(mapping, JSON.stringify(plan))
    const env = { ...process.env, LINGNET_TARGET_ADMIN_TOKEN: 'target-admin-fixture' }
    const auditArgs = [cli, 'audit-legacy-acl-accounts', source, mapping]
    await assert.rejects(execute(process.execPath, auditArgs, { env, windowsHide: true }), (error: unknown) => {
      const blocked = JSON.parse((error as { stdout: string }).stdout).blocked
      assert.deepEqual(blocked, [{ id: '2', reason: 'inactive' }, { id: '3', reason: 'missing' }])
      return true
    })
    await assert.rejects(stageLegacyAcl(source, candidate, plan, env, true), /不可访问/)
    assert.equal(existsSync(candidate), false)
    rows.set('2', { exists: true, ...roles, canonical: false })
    rows.set('3', { exists: true, ...roles, preview: false, canonical: false })
    assert.deepEqual((await auditLegacyAclAccounts(source, plan, 'target-admin-fixture')).blocked,
      [{ id: '3', reason: 'preview-denied' }])
    await assert.rejects(auditLegacyAclAccounts(source, plan, 'regular-user'), /拒绝超管凭据/)
    issuer = 'codeyun'
    await assert.rejects(auditLegacyAclAccounts(source, plan, 'target-admin-fixture'), /回执与请求不符/)
    issuer = 'codehub'
    rows.set('3', { exists: true, ...roles, canonical: false })
    const audit = JSON.parse((await execute(process.execPath, auditArgs, { env, windowsHide: true })).stdout)
    assert.deepEqual(audit, { verified: true, canonicalReady: false, issuer: 'codehub',
      accounts: 3, blocked: [], canonicalDenied: ['2', '3'], superusers: ['1'] })
    const staged = await execute(process.execPath, [cli, 'stage-legacy-acl', source, mapping, candidate, '--verify-target-accounts'],
      { env, windowsHide: true })
    assert.deepEqual(JSON.parse(staged.stdout).accountAudit, audit)
    assert.equal((await verifyLegacyAcl(candidate)).verified, true)
    assert.deepEqual([...requests], ['GET'])
  } finally {
    host.closeAllConnections()
    await new Promise<void>(done => host.close(() => done()))
  }
})
