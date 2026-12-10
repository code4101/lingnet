import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import { keyOf, type SessionRef } from '../src/domain.ts'
import { activateLegacyHostedTakeover, stageLegacyAcl, stageLegacyHostedTakeover, verifyLegacyHostedTakeover } from '../server/legacy-acl.ts'
import { legacySupplierMappingDigest, readLegacySupplierMapping } from '../server/legacy-combination.ts'
import { stageLegacyWebNativeRollback } from '../server/legacy-native-rollback.ts'
import { projectLegacyTerminalComments, projectLegacyTerminalRollback } from '../server/legacy-terminal-rollback.ts'
import { legacyTerminalOutboxSeal, readLegacyTerminalStream, stageLegacyTerminalOutbox } from '../server/legacy-terminal-source.ts'
import { projectTerminalModelSettings } from '../server/terminal-model-control.ts'
import { TerminalQueuePlans } from '../server/terminal-queue-plans.ts'
import { writeCandidate } from '../server/legacy-stage.ts'
import { exportLegacyWebRollback } from '../server/legacy-web-rollback.ts'
import { LiveClaudeTerminals } from '../server/live-terminals.ts'
import { projectLegacyFeedbackCategories } from '../server/legacy-web-rollback-categories.ts'
import { FeedbackCatalog } from '../server/feedback-catalog.ts'
import { Repository } from '../server/repository.ts'
import { SessionDocuments } from '../server/session-documents.ts'
import { backupWorkspace, databaseName } from '../server/storage-snapshot.ts'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { TerminalImageFiles, terminalImages } from '../server/terminal-images.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { verifyRolledBackTerminalClaude } from './legacy-claude-takeover-fixture.ts'

const execute = promisify(execFile)
const cli = join(import.meta.dirname, '../server/recovery-cli.ts')
const host = { issuer: 'codeyun', verifier: 'http://127.0.0.1:19173/identity', origin: 'http://127.0.0.1:19174' } as const
const viewer = { id: 'fixture-admin', name: 'Fixture', superuser: true }
const folder = { id: 'initial-web', name: 'Web', harness: 'codex', writable: true, color: '#555555' } as const
const old = { ai: 'codex', id: 'old-session' } as const
const held = { ai: 'codex', id: 'held-session' } as const
const fresh = { ai: 'codex', id: 'fresh-session' } as const
const unstarted = { ai: 'codex', id: 'unstarted-session' } as const
const now = 1_700_000_000_000
const previousRuntime = { model: 'previous-model', effort: 'low', permission_mode: 'read-only', resource: 'old-service' }
const oldQueueId = 'old-outbox-001'
const oldRequestId = 'old-request-001'
const oldGuide = { id: 'old-outbox-guide', requestId: 'old-request-guide', text: '一代旧引导' }
const heldQueueId = 'old-outbox-002'
const heldRequestId = 'old-request-002'
const oldControls = [
  { id: 'old-outbox-model', requestId: 'old-request-model', kind: 'model', control: { model: 'cutover-old-model' } },
  { id: 'old-outbox-pause', requestId: 'old-request-pause', kind: 'pause', control: { resume_at: 1_900_000_000 } },
] as const
const files = [
  { name: '备忘:说明.txt', type: 'text/plain', bytes: Buffer.from('A') },
  { name: 'pixel.gif', type: 'image/gif', bytes: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') },
]
const receiverRoot = process.env.LINGNET_TEST_LEGACY_ROLLBACK_ROOT
const receiverPython = process.env.LINGNET_TEST_LEGACY_PYTHON

test('a hosted takeover keeps the existing native workspace and rejects reused request IDs', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-combined-workspace-'))
  const root = scratch.path
  const { acl } = await fixture(root)
  const source = join(root, 'existing'), backup = join(root, 'existing-backup'), candidate = join(root, 'combined')
  await mkdir(source)
  const original = new Repository(join(source, databaseName('native')), false, false, true, true)
  const reader = { id: 'collaborator', name: 'Collaborator', superuser: false }
  const outsider = { ...reader, id: 'outsider' }
  const dsh = { ai: 'dsh', id: 'existing-dsh-session' } as const
  const dshKey = keyOf(dsh)
  const dshDirectory = join(source, 'dsh-attachments', createHash('sha256').update(dshKey).digest('hex'))
  const filename = createHash('sha256').update(files[1]!.bytes).digest('hex') + '.gif'
  const pendingDue = Date.now() + 60_000
  const retryDefaults = { limit: 3, delayMs: 60_000 }
  let cancelledItem: string
  let attachment: string
  try {
    const project = original.createFolder('二代已有分组', 'codex', viewer)
    original.saveChatRetrySettings(retryDefaults, { expectedRevision: 0, changes: { limit: 0, delayMs: 25_000 } })
    original.replaceFolderPermissions(project.id, { manage: [viewer.id], edit: [], read: [reader.id] }, viewer)
    original.submit('existing-answered', { draft: { ...fresh, folder: project.id, parent: null } }, '二代提问', files, viewer,
      { allowed: [], draftTitle: { name: '草稿名称随备份保留', revision: 1 } })
    assert.equal(original.claim()?.item.id, 'existing-answered')
    original.settle(fresh, 'existing-answered', { model: 'fixture', text: '二代答复', nativeId: 'existing-native-thread' }, 'existing-reply')
    assert.equal(original.markSessionRead(fresh, 'existing-reply', viewer), true)
    original.armGoal(fresh, 'existing-native-thread', now)
    original.saveMemo(fresh, '二代备忘', undefined, viewer)
    original.saveSessionTrigger(fresh, 'combined-cancelled', { label: '二代触发', message: '二代取消项',
      schedule: { kind: 'event' }, enabled: true }, viewer)
    assert.equal(original.wakeSessionTrigger(fresh, 'combined-cancelled', undefined, viewer).state, 'queued')
    cancelledItem = original.conversation(fresh, viewer).queue[0]!.id
    original.removeQueued(fresh, cancelledItem)
    original.submit('existing-pending', { session: fresh }, '二代待发', [], viewer, { allowed: [], notBefore: pendingDue })
    original.setQueuePaused(fresh, true, viewer)
    const dshFolder = original.createFolder('二代 DSH', 'dsh', viewer)
    original.submit('existing-dsh-message', { draft: { ...dsh, folder: dshFolder.id, parent: null } }, '二代图片', [files[1]!], viewer)
    const dshWork = original.claim()!
    assert.equal(dshWork.item.id, 'existing-dsh-message')
    attachment = original.queuedFiles(dshWork.item)[0]!.id
    original.rememberDshAttachment(dshKey, attachment, dshDirectory, filename)
    assert.equal(original.dshAttachmentBytes(keyOf(fresh), attachment), undefined)
    original.settle(dsh, dshWork.item.id, { model: 'fixture', text: 'DSH 回复', nativeId: 'existing-dsh-thread' })
  } finally { original.close() }
  const saved = await backupWorkspace('native', source, backup)
  assert.equal(saved.counts.submission_schedules, 1)
  const result = await stageLegacyHostedTakeover(acl, candidate, true, [], {}, backup)
  assert.equal(result.sessions, 3)
  assert.equal(result.existingNativeSessions, 2)
  assert.equal(result.existingNativeQueue, 1)
  assert.equal((await verifyLegacyHostedTakeover(candidate)).existingNativeBackupSha256, saved.sha256)
  await activateLegacyHostedTakeover(candidate, host)
  const merged = new Repository(join(candidate, databaseName('native')), false, false, true, true, host, 'native-takeover')
  try {
    const legacy = merged.conversation(old, viewer)
    assert.equal(legacy.messages.at(-1)?.text, '基线回答')
    assert.equal(legacy.session.unreadReplyId, undefined)
    assert.equal(legacy.queue[0]?.state, 'uncertain')
    const retained = merged.conversation(fresh, viewer)
    assert.deepEqual(merged.chatRetrySettings(retryDefaults), { limit: 0, delayMs: 25_000, revision: 1 })
    assert.equal(retained.session.unreadReplyId, undefined)
    assert.equal(merged.conversation(fresh, reader).session.unreadReplyId, 'existing-reply')
    assert.deepEqual(merged.dshAttachmentReferences(dshKey).map(row => ({ ...row })), [{ attachment, directory: dshDirectory, filename }])
    assert.deepEqual(Buffer.from(merged.dshAttachmentBytes(dshKey, attachment)!), files[1]!.bytes)
    assert.equal(retained.messages.at(-1)?.text, '二代答复')
    assert.equal(retained.session.name, '草稿名称随备份保留')
    merged.submit('existing-answered', { draft: { ...fresh, folder: retained.session.folder, parent: null } }, '二代提问', files, viewer,
      { allowed: [], draftTitle: { name: '迁移后收到的新名称', revision: 2 } })
    assert.equal(merged.conversation(fresh, viewer).session.name, '迁移后收到的新名称')
    assert.equal(merged.conversation(fresh, viewer).messages.filter(message => message.text === '二代提问').length, 1)
    assert.equal(retained.messages[0]?.attachments?.length, files.length)
    assert.equal(retained.memos[0]?.text, '二代备忘')
    assert.equal(merged.nativeThread(fresh)?.nativeId, 'existing-native-thread')
    assert.equal(retained.queue[0]?.id, 'existing-pending')
    assert.equal(retained.queue[0]?.state, 'pending')
    assert.equal(retained.queue[0]?.notBefore, pendingDue)
    assert.equal(retained.queuePaused, true)
    assert.equal(merged.db.prepare('SELECT name FROM session_trigger_cancellations WHERE item=?').get(cancelledItem)?.name,
      'combined-cancelled')
    assert.equal(merged.conversation(fresh, reader).messages.at(-1)?.text, '二代答复')
    assert.throws(() => merged.conversation(fresh, outsider), /会话不存在/)
    assert.equal(merged.claim(), undefined)
    assert.equal(merged.nextGoalWake([]), undefined)
    merged.setQueuePaused(fresh, false, viewer)
    assert.equal(merged.claim(pendingDue - 1), undefined)
    assert.equal(merged.claim(pendingDue)?.item.id, 'existing-pending')
    merged.settle(fresh, 'existing-pending', { model: 'fixture', text: '队列已结算', nativeId: 'existing-native-thread' })
    assert.equal(merged.nextGoalWake([])?.nativeId, 'existing-native-thread')
  } finally { merged.close() }

  const reused = new Repository(join(source, databaseName('native')), false, false, true, true)
  try { reused.submit(oldRequestId, { session: fresh }, '冲突的旧版投递编号', [], viewer) }
  finally { reused.close() }
  const conflict = join(root, 'conflict-backup')
  await backupWorkspace('native', source, conflict)
  await assert.rejects(stageLegacyHostedTakeover(acl, join(root, 'rejected'), true, [], {}, conflict), /二代投递编号与旧版回执重叠/)
})

test('a stopped native backup carries a confirmed interrupt guide into hosted takeover', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-native-guide-merge-'))
  const { acl } = await fixture(scratch.path)
  const source = join(scratch.path, 'native-existing'), candidate = join(scratch.path, 'candidate')
  await mkdir(source)
  const original = new Repository(join(source, databaseName('native')), false, false, true, true)
  try {
    const project = original.createFolder('二代引导分组', fresh.ai, viewer)
    original.submit('original-turn', { draft: { ...fresh, folder: project.id, parent: null } }, '当前轮次', [], viewer)
    assert.equal(original.claim()?.item.id, 'original-turn')
    original.setQueuePaused(fresh, true, viewer)
    original.submit('ordinary-waiting', { session: fresh }, '普通待发', [], viewer)
    original.submit('confirmed-guide', { session: fresh }, '已确认的引导', [], viewer)
    original.beginSteer(fresh, 'confirmed-guide', 'original-turn', viewer, true)
    original.finishInterruptGuide(fresh, 'original-turn',
      { model: 'fixture', text: '当前轮次答复', nativeId: 'native-guide-thread' }, '')
    assert.equal(original.conversation(fresh, viewer).queue.find(item => item.id === 'confirmed-guide')?.priorityGuide, true)
  } finally { original.close() }

  const backup = join(scratch.path, 'stopped-backup')
  await backupWorkspace('native', source, backup)
  assert.equal((await stageLegacyHostedTakeover(acl, candidate, true, [], {}, backup)).existingNativeQueue, 2)
  await activateLegacyHostedTakeover(candidate, host)
  const merged = new Repository(join(candidate, databaseName('native')), false, false, true, true, host, 'native-takeover')
  try {
    assert.equal(merged.claim()?.item.id, 'confirmed-guide')
    merged.settle(fresh, 'confirmed-guide', { model: 'fixture', text: '引导已完成', nativeId: 'native-guide-thread' })
    const view = merged.conversation(fresh, viewer)
    assert.equal(view.queuePaused, true)
    assert.deepEqual(view.queue.map(item => item.id), ['ordinary-waiting'])
    assert.equal(merged.claim(), undefined)
  } finally { merged.close() }
})

for (const action of ['move', 'move-with-queue', 'archive', 'move-archive', 'folder-settings', 'delete-folder', 'delete-empty-folder',
  'folder-access', 'create-folder', 'create-empty-folder'] as const) {
  test(`rollback restores web session catalog changes: ${action}`, {
    skip: !receiverRoot || !receiverPython,
  }, async () => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-layout-'))
    const scratch = root.path, target = join(scratch, 'legacy-target')
    const script = join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py')
    const legacy = (file: string) => execute(receiverPython!, ['-B', script, file, target], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    const settingsOnly = action === 'folder-settings'
    const changingAccess = action === 'folder-access'
    const creating = action === 'create-folder' || action === 'create-empty-folder'
    const creationEmpty = action === 'create-empty-folder'
    const createdChild = { ai: 'claude-code', id: fresh.id } as const
    const createdArchive = { ai: 'claude-code', id: 'fresh-archived' } as const
    const deleting = action === 'delete-folder' || action === 'delete-empty-folder'
    const empty = action === 'delete-empty-folder'
    const defaults = settingsOnly || empty
    const init = action === 'delete-folder' ? '--init-folder-deletion' :
      changingAccess ? '--init-folder-access' : defaults ? '--init-folder-settings' : '--init-layout'
    const created = (await legacy(init)).stdout.trim()
    const [destId, survivingId] = action === 'delete-folder' ? JSON.parse(created) as [string, string] : [created]
    const omittedDefaults = { preferredHarness: 'codex' as const, displayLimit: 7,
      runtimeDefaults: { 'claude-code': { model: 'other-model' } },
      supplierDefaults: { codex: { legacyResource: 'fixed-source' }, 'claude-code': { legacyResource: 'other-source' } },
      permissionDefaults: { codex: 'read-only', 'claude-code': 'bypassPermissions' } }
    const destination = { ...folder, id: destId, name: 'Destination',
      ...(defaults ? { sort: 'updated-desc' as const, cwd: 'C:/original', model: 'previous-model', effort: 'low' } : {}),
      ...(empty ? omittedDefaults : {}) }
    const groups = [folder, destination, ...(survivingId ? [{ ...folder, id: survivingId, name: 'Surviving group' }] : [])]
    const child = { ai: 'claude-code', id: 'branch-child' } as const
    const anchor = { ai: 'codex', id: 'destination-parent' } as const
    const sibling = { ai: 'dsh', id: 'destination-sibling' } as const
    const rows = ([[old, folder, null], [child, folder, old], [held, folder, null],
      [anchor, destination, null], [sibling, destination, anchor]] as const)
      .filter(([, group]) => !(settingsOnly || empty) || group.id !== destination.id)
    const aclProof = { owner: '', configured: false, grants: { manage: [], edit: [], read: [] } }
    const accessProof = { owner: 'legacy-owner', configured: true,
      grants: { manage: ['legacy-owner'], edit: ['legacy-editor'], read: ['legacy-reader'] } }
    const accounts = changingAccess ? ['owner', 'editor', 'reader'].map(role => ({ source: 'legacy-' + role, target: 'native-' + role })) : []
    const batch = join(scratch, 'batch'), acl = join(scratch, 'acl'), native = join(scratch, 'native')
    const evidence = { format: 'lingnet-legacy-history-batch-v1', folderSources: 1,
      folders: groups.map(source => ({ source, acl: changingAccess && source.id === folder.id ? accessProof : aclProof })),
      ...(settingsOnly || deleting || creating || changingAccess
        ? { completeDirectory: true, fullWebFolders: groups.map(group => group.id) } : {}),
      sessions: rows.map(([source]) => ({ source, messages: 0, records: 0 })), messages: 0, attachments: 0,
      outboxItems: 0, sourceNode: 'synthetic-old-node', deliverySourceSha256: '1'.repeat(64) }
    const batchEvidence = createHash('sha256').update(JSON.stringify(evidence)).digest('hex')
    await writeCandidate(batch, async database => {
      const repo = new Repository(database)
      try {
        const writer = repo.beginLegacyBatch()
        for (const group of groups) writer.addFolder(group)
        for (const [session, group, parent] of rows) writer.add({
          session: { ...session, parent, folder: group.id, name: session.id, updatedAt: now,
            status: 'idle', archived: false, memoCount: 0, queueCount: 0 }, folder: group, messages: [], receipts: [],
          outbox: { state: { manualPaused: false, hasDeliveryMetadata: true, failedTurn: false, settings: {},
            turnStatus: null, autoplan: false }, rows: [] },
        })
        writer.seal(batchEvidence)
      } finally { repo.close() }
      return { manifest: evidence, result: undefined }
    })
    await stageLegacyAcl(batch, acl, { target: host, accounts, superuserOnly: groups.filter(group =>
      !changingAccess || group.id !== folder.id).map(group => group.id) }, {})
    await stageLegacyHostedTakeover(acl, native, true, [], {})
    await activateLegacyHostedTakeover(native, host)
    const repo = new Repository(join(native, databaseName('native')), false, false, true, true, host, 'native-takeover')
    const movedArchive = action === 'move-archive'
    const archived = action === 'archive' || movedArchive
    const withQueue = action === 'move-with-queue' || archived
    const newBranch = action === 'move-with-queue'
    let newFolder: string | undefined
    try {
      if (creating) {
        newFolder = repo.createFolder('新增网页分组', 'claude-code', viewer, 'new-model', 'C:/new', 'low').id
        repo.updateFolder(newFolder, undefined, undefined, undefined, undefined, undefined, undefined,
          { preferredHarness: 'codex', displayLimit: 20 })
        repo.updateFolder(newFolder, undefined, undefined, 'new-codex-model', undefined, undefined, undefined,
          { runtime: 'codex', supplier: { legacyResource: '' }, permissionMode: 'read-only' })
        repo.sortFolder(newFolder, 'updated-desc')
        repo.replaceFolderPermissions(newFolder, { manage: [viewer.id], edit: [], read: ['native-shared'] }, viewer)
        if (!creationEmpty) {
          repo.placeSession(old, { sourceFolder: folder.id, folder: newFolder, parent: null, relative: null, after: false }, viewer)
          repo.placeSession(held, { sourceFolder: folder.id, folder: newFolder, parent: null, relative: null, after: false }, viewer)
          repo.submit('created-moved-item', { session: held }, '移入新组后归档', [], viewer)
          repo.archive(held, viewer)
          repo.submit('created-folder-item', { draft: { ...createdChild, folder: newFolder, parent: old } }, '新组子会话', [], viewer)
          repo.submit('created-archived-item', { draft: { ...createdArchive, folder: newFolder, parent: null } }, '新组待归档', [], viewer)
          repo.archive(createdArchive, viewer)
          repo.orderFolders([newFolder, folder.id, destination.id], viewer)
        }
      } else if (changingAccess) {
        repo.replaceFolderPermissions(folder.id, { manage: ['native-editor'], edit: ['native-owner'], read: ['native-added'] }, viewer)
        repo.updateFolder(folder.id, '授权与改名同批')
        repo.submit('acl-queued-prompt', { session: old }, '队列保留', [], viewer)
      } else if (settingsOnly) {
        const repair = { format: 'lingnet-legacy-folder-defaults-repair-v1' as const, batchEvidence,
          node: 'synthetic-old-node', folders: [{ id: destination.id, harness: destination.harness, ...omittedDefaults }] }
        const proof = { ...repair, sha256: createHash('sha256').update(JSON.stringify(repair)).digest('hex') }
        repo.updateFolder(destination.id, undefined, undefined, null, undefined, undefined, undefined,
          { runtime: 'claude-code', displayLimit: 0, permissionMode: null })
        assert.throws(() => repo.installLegacyFolderDefaults({ ...proof, batchEvidence: '0'.repeat(64) }), /接管批次不一致/)
        assert.deepEqual(repo.installLegacyFolderDefaults(proof), { updated: 1, alreadyApplied: false })
        assert.deepEqual(repo.installLegacyFolderDefaults(proof), { updated: 0, alreadyApplied: true })
        const installed = repo.overview(false, viewer).folders.find(item => item.id === destination.id)!
        assert.equal(installed.displayLimit, 0)
        assert.equal(installed.model, 'previous-model')
        assert.equal(installed.runtimeDefaults, undefined)
        assert.deepEqual(installed.permissionDefaults, { codex: 'read-only' })
        repo.updateFolder(destination.id, '新分组名称', 'created-asc', null, 'C:/next', 'high', undefined,
          { preferredHarness: 'claude-code', displayLimit: 0 })
        repo.updateFolder(destination.id, undefined, undefined, null, undefined, 'medium', undefined,
          { runtime: 'claude-code', supplier: { legacyResource: '' }, permissionMode: 'plan' })
        repo.orderFolders([destination.id, folder.id], viewer)
      } else if (action === 'delete-folder') {
        repo.placeSession(held, { sourceFolder: folder.id, folder: destination.id, parent: null, relative: anchor, after: false }, viewer)
        repo.placeSession(anchor, { sourceFolder: destination.id, folder: folder.id, parent: null, relative: old, after: true }, viewer)
        repo.submit('delete-completed-prompt', { session: old }, '已完成提问', [], viewer)
        assert.equal(repo.claim()?.item.id, 'delete-completed-prompt')
        repo.settle(old, 'delete-completed-prompt', { text: '已完成答复', model: 'codex-default', nativeId: 'fixture-delete-thread' })
        repo.submit('delete-moved-prompt', { session: anchor }, '移组后排队', [], viewer)
        repo.submit('delete-existing-prompt', { session: old }, '原会话排队', [], viewer)
        repo.submit('delete-new-prompt', { draft: { ...fresh, folder: folder.id, parent: old } }, '新会话排队', [], viewer)
        repo.removeFolder(folder.id)
        repo.orderFolders([survivingId!, destination.id], viewer)
      } else if (empty) {
        repo.removeFolder(destination.id)
      } else if (!archived || movedArchive) {
        repo.placeSession(old, { sourceFolder: folder.id, folder: destination.id, parent: anchor, relative: sibling, after: false }, viewer)
      }
      if (withQueue) repo.submit('queued-prompt', { session: old }, '保留排队消息', [], viewer)
      if (newBranch) {
        repo.submit('branch-prompt', { draft: { ...fresh, folder: destination.id, parent: old } }, '新版新增的分支', [], viewer)
        repo.updateFolder(destination.id, '移组同时改名')
      }
      if (archived) repo.archive(old, viewer)
    } finally { repo.close() }
    const backup = join(scratch, 'backup'), selection = join(scratch, 'selected.json'), output = join(scratch, 'out.json')
    await backupWorkspace('native', native, backup)
    const exportBundle = () => exportLegacyWebRollback(acl, batch, backup, selection, output, true)
    if (creating) {
      const scope = { sessions: [], folders: [newFolder], ...(!creationEmpty ? { folderOrder: true } : {}) }
      await writeFile(selection, JSON.stringify(scope))
      await assert.rejects(exportBundle(), /缺少明确的旧版账号映射/)
      await assert.rejects(lstat(output), { code: 'ENOENT' })
      const mappings = [{ source: 'legacy-creator', target: viewer.id }, { source: 'legacy-shared', target: 'native-shared' }]
      await writeFile(selection, JSON.stringify({ ...scope, accounts: mappings }))
      const counts = { sessions: creationEmpty ? 0 : 3, catalogFolders: creationEmpty ? 1 : 2, createdFolders: 1,
        ...(!creationEmpty ? { reorderedFolders: 3, archivedSessions: 2 } : {}), completed: 0, queued: creationEmpty ? 0 : 3 }
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', ...counts })
      const wire = JSON.parse(await readFile(output, 'utf8'))
      assert.deepEqual(wire.folderCreates[0].access.grants, { manage: ['legacy-creator'], edit: [], read: ['legacy-shared'] })
      const graph = wire.layout.find((row: { folder: string }) => row.folder === newFolder)
      assert.equal(graph.baseline, null)
      assert.deepEqual(graph.expected, [])
      if (creationEmpty) assert.deepEqual(graph.current, [])
      else {
        assert.deepEqual(graph.current.find((row: SessionRef) => row.id === createdChild.id), { ...createdChild, parent: old })
        assert.deepEqual(graph.archived, [createdArchive])
        assert.deepEqual(wire.layout.find((row: { folder: string }) => row.folder === folder.id).archived, [held])
        assert.equal(wire.sessions.find((row: SessionRef) => row.id === held.id).folder, folder.id)
      }
      await writeFile(selection, JSON.stringify({ allWebChanges: true, accounts: mappings }))
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', allWebChanges: true, ...counts })
      assert.deepEqual(JSON.parse((await legacy(output)).stdout), { ...counts, alreadyApplied: false })
      return
    }
    if (changingAccess) {
      const scope = { sessions: [old], folders: [folder.id], folderAccess: [folder.id] }
      await writeFile(selection, JSON.stringify(scope))
      await assert.rejects(exportBundle(), /缺少明确的旧版账号映射/)
      await writeFile(selection, JSON.stringify({ ...scope, accounts: [{ source: 'legacy-owner', target: 'native-added' }] }))
      await assert.rejects(exportBundle(), /回切账号映射与封存权限冲突/)
      await assert.rejects(lstat(output), { code: 'ENOENT' })
      const counts = { sessions: 1, folderChanges: 1, folderAccessChanges: 1, completed: 0, queued: 1 }
      await writeFile(selection, JSON.stringify({ ...scope, accounts: [{ source: 'legacy-added', target: 'native-added' }] }))
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', ...counts })
      const wire = JSON.parse(await readFile(output, 'utf8'))
      assert.deepEqual(wire.folderAccess[0].current, { owner: 'legacy-editor', configured: true,
        grants: { manage: ['legacy-editor'], edit: ['legacy-owner'], read: ['legacy-added'] } })
      await writeFile(selection, JSON.stringify({ allWebChanges: true }))
      await assert.rejects(exportBundle(), /缺少明确的旧版账号映射/)
      await writeFile(selection, JSON.stringify({ allWebChanges: true, accounts: [{ source: 'legacy-added', target: 'native-added' }] }))
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', allWebChanges: true, ...counts })
      assert.deepEqual(JSON.parse((await legacy(output)).stdout), { ...counts, alreadyApplied: false })
      return
    }
    if (deleting) {
      const id = empty ? destination.id : folder.id
      await writeFile(selection, JSON.stringify({ sessions: [], folders: [id], ...(survivingId ? { folderOrder: true } : {}) }))
      const counts = { sessions: empty ? 0 : 3, catalogFolders: empty ? 1 : 2, deletedFolders: 1,
        ...(!empty ? { archivedSessions: 5, reorderedFolders: 2 } : {}), completed: empty ? 0 : 1, queued: empty ? 0 : 3 }
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', ...counts })
      const wire = JSON.parse(await readFile(output, 'utf8'))
      const removed = wire.layout.find((row: { folder: string }) => row.folder === id)
      assert.deepEqual(removed.current, [])
      if (!empty) {
        assert.deepEqual(removed.archived, [old, child, fresh])
        const survivor = wire.layout.find((row: { folder: string }) => row.folder === destination.id)
        assert.deepEqual(survivor.archived, [anchor, sibling])
        assert.deepEqual(survivor.current, [{ ...held, parent: null }])
        assert.equal(wire.sessions.find((row: SessionRef) => row.id === anchor.id).folder, destination.id)
      }
      await writeFile(selection, JSON.stringify({ allWebChanges: true }))
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', allWebChanges: true, ...counts })
      assert.deepEqual(JSON.parse((await legacy(output)).stdout), { ...counts, alreadyApplied: false })
      return
    }
    if (settingsOnly) {
      await writeFile(selection, JSON.stringify({ sessions: [], folders: [destination.id], folderOrder: true }))
      const counts = { sessions: 0, folderChanges: 1, reorderedFolders: 2, completed: 0, queued: 0 }
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', ...counts })
      const wire = JSON.parse(await readFile(output, 'utf8'))
      assert.deepEqual(wire.folderChanges[0].expected.permissionModes, omittedDefaults.permissionDefaults)
      assert.equal(wire.folderChanges[0].expected.displayLimit, 7)
      assert.deepEqual(wire.folderChanges[0].current,
        { name: '新分组名称', sort: 'created-asc', cwd: 'C:/next', model: null, effort: 'high',
          preferredHarness: 'claude-code', displayLimit: 0, runtimeDefaults: { 'claude-code': { effort: 'medium' } },
          resources: { codex: 'fixed-source', 'claude-code': '' }, permissionModes: { codex: 'read-only', 'claude-code': 'plan' } })
      await writeFile(selection, JSON.stringify({ allWebChanges: true }))
      assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', allWebChanges: true, ...counts })
      assert.deepEqual(JSON.parse((await legacy(output)).stdout), { ...counts, alreadyApplied: false })
      return
    }
    await writeFile(selection, JSON.stringify(archived ? [child] : [old]))
    await assert.rejects(exportBundle(), archived ? /归档会话须选择/ : /会话树移组或父项变更须完整选择/)
    await assert.rejects(lstat(output), { code: 'ENOENT' })
    if (movedArchive) {
      await writeFile(selection, JSON.stringify([old]))
      await assert.rejects(exportBundle(), /会话树移组或父项变更须完整选择/)
    }
    if (newBranch) {
      await writeFile(selection, JSON.stringify([child, old]))
      await assert.rejects(exportBundle(), /移组范围内的新会话须一并选择/)
      await writeFile(selection, JSON.stringify({ sessions: [child, old, fresh], folders: [destination.id], folderOrder: true }))
      await assert.rejects(exportBundle(), /分组顺序需要完整旧版分组封存/)
    }
    // Archiving promotes the child even when the caller selects only the archived session.
    await writeFile(selection, JSON.stringify(movedArchive ? [old, child] : archived ? [old] :
      newBranch ? { sessions: [child, old, fresh], folders: [destination.id] } : [child, old]))
    const queued = Number(withQueue) + Number(newBranch)
    const counts = { sessions: queued, catalogFolders: archived && !movedArchive ? 1 : 2, completed: 0, queued,
      ...(archived ? { archivedSessions: 1 } : {}), ...(newBranch ? { folderChanges: 1 } : {}) }
    assert.deepEqual(await exportBundle(), { node: 'synthetic-old-node', ...counts })
    const wire = JSON.parse(await readFile(output, 'utf8'))
    if (archived) {
      const group = wire.layout.find((row: { folder: string }) => row.folder === folder.id)
      assert.deepEqual(group.archived, [old])
      assert.equal(wire.sessions[0].folder, folder.id)
      if (movedArchive) {
        const moved = wire.layout.find((row: { folder: string }) => row.folder === destination.id)
        assert.deepEqual(group.current, [{ ...held, parent: null }])
        assert.deepEqual(moved.current.find((entry: SessionRef) => entry.id === child.id), { ...child, parent: anchor })
      } else {
        assert.deepEqual(group.current, [{ ...child, parent: null }, { ...held, parent: null }])
      }
    } else {
      const moved = wire.layout.find((row: { folder: string }) => row.folder === destination.id)
      assert.deepEqual(moved.current.find((entry: SessionRef) => entry.id === child.id), { ...child, parent: old })
      if (newBranch) assert.deepEqual(moved.current.find((entry: SessionRef) => entry.id === fresh.id), { ...fresh, parent: old })
      assert.deepEqual(moved.current.filter((entry: { parent?: SessionRef }) => entry.parent?.id === anchor.id),
        [{ ...old, parent: anchor }, { ...sibling, parent: anchor }])
    }
    assert.deepEqual(JSON.parse((await legacy(output)).stdout), { ...counts, alreadyApplied: false })
  })
}

for (const withFiles of [false, true]) {
  test(`Node rollback output ${withFiles ? 'with attachments' : 'without attachments'} installs in the stopped legacy Store twice`, {
    skip: !receiverRoot || !receiverPython,
  }, async () => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-roundtrip-'))
    const source = await fixture(root.path, withFiles, false, withFiles, withFiles, false, withFiles ? old.id : null)
    const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
    try {
      repo.rename(old, '切换后标题', viewer)
      if (withFiles) {
        repo.setSessionOptions(unstarted, { model: null }, viewer)
        repo.rename(unstarted, '无投递改名', viewer)
      }
    } finally { repo.close() }
    if (withFiles) await source.select([old, held, fresh, unstarted])
    const stopped = await source.snapshot('cross-backup')
    await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true, source.mapping)
    const bundle = JSON.parse(await readFile(source.output, 'utf8'))
    const renamed = bundle.sessions.find((session: { id: string }) => session.id === old.id)
    assert.equal(renamed.name, '切换后标题')
    assert.deepEqual(renamed.nameChange, { expected: withFiles ? old.id : null })
    if (withFiles) assert.deepEqual(bundle.sessions.find((session: { id: string }) => session.id === unstarted.id),
      { ...unstarted, folder: folder.id, name: '无投递改名', base: 0, completed: [], queue: [], nameChange: { expected: null } })
    const { stdout } = await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      source.output, join(root.path, 'legacy-target')], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    assert.deepEqual(JSON.parse(stdout), { sessions: withFiles ? 4 : 3, completed: 2, queued: 3, alreadyApplied: false })
  })
}

async function fixture(root: string, withFiles = false, changedUploadType = false, withRuntime = false,
  switchSupplier = false, withControls = false, manualName?: string | null, completeDirectory = false,
  heldComments: { id: string; remark: string; tag: string; createdAt: number }[] = [],
  completedComments: typeof heldComments = [], legacyTriggers = false, legacyGuide = false) {
  const attachments = withFiles ? files : []
  const batch = join(root, 'batch'), acl = join(root, 'acl'), native = join(root, 'native')
  const selection = join(root, 'selection.json')
  const legacyHeldId = legacyTriggers ? 'trigger-' + 'b'.repeat(64) : heldQueueId
  const output = join(root, 'rollback.json')
  const mapping = switchSupplier ? join(root, 'suppliers.json') : undefined
  if (mapping) await writeFile(mapping, JSON.stringify({ codex: { 'old-service': 'default', 'selected-service': 'backup' } }))
  const supplierMappingDigest = mapping ? legacySupplierMappingDigest(await readLegacySupplierMapping(mapping)) : undefined
  const oldSource = withRuntime ? { ...old, model: previousRuntime.model, effort: previousRuntime.effort,
    legacyPermissionMode: previousRuntime.permission_mode } : old
  const supplierSettings = withRuntime ? { supplier: null } : undefined
  const aclProof = completeDirectory ? { owner: '', configured: false, grants: { manage: [], edit: [], read: [] } } : null
  const evidence = {
    format: 'lingnet-legacy-history-batch-v1', folderSources: 1, folders: [{ source: folder, acl: aclProof }],
    sessions: [{ source: oldSource, messages: 2, records: 5, supplierSettings, manualName,
      rawHistorySha256: 'a'.repeat(64), prefixToolSha256: 'b'.repeat(64) }, { source: held, messages: 0, records: 0 },
      { source: unstarted, messages: 0, records: 0, historyState: 'registered-without-transcript', receipts: { count: 0 },
        manualName: manualName !== undefined ? null : undefined }],
    messages: 2, attachments: 0, outboxItems: (withControls ? 4 : 2) + Number(legacyGuide),
    ...(withRuntime ? { supplierSessions: 1, supplierSourceDigest: '2'.repeat(64), supplierMappingDigest } : {}),
    ...(completeDirectory ? { completeDirectory, fullWebFolders: [folder.id] } : {}),
    sourceNode: 'synthetic-old-node', deliverySourceSha256: '1'.repeat(64),
  }
  await writeCandidate(batch, async database => {
    const repo = new Repository(database)
    try {
      const writer = repo.beginLegacyBatch()
      for (const [target, id, requestId, text] of [
        [old, oldQueueId, oldRequestId, '旧队列完成'],
        [held, legacyHeldId, heldRequestId, '旧队列仍未投递'],
      ] as const) {
        const settings = target === old && withRuntime ? previousRuntime : {}
        const controls = target === held && withControls ? oldControls : []
        const guide = target === old && legacyGuide
        writer.add({
          session: { ...(target === old ? oldSource : target), folder: folder.id, name: target.id,
            parent: null, status: 'idle', archived: false, updatedAt: now, memoCount: 0, queueCount: 1 + Number(guide) }, folder,
          supplierSettings: target === old ? supplierSettings : undefined,
          messages: target === old ? [
            { message: { id: 'original-prompt', role: 'user', text: '基线问题', createdAt: now - 20 }, files: [] },
            { message: { id: 'original-reply', role: 'assistant', text: '基线回答', createdAt: now - 10 }, files: [] },
          ] : [],
          outbox: { state: { manualPaused: !legacyTriggers || target !== held,
            ...(legacyTriggers || guide ? { sourceStopped: true } : {}), hasDeliveryMetadata: true, failedTurn: false, settings,
            turnStatus: null, autoplan: false }, rows: [
            ...controls.map((entry, index) => ({
              metadata: { ...entry, state: 'pending' as const, channel: 'chat' as const, steer: false, editing: false },
              text: '', createdAt: now - 10 + index, files: [], comments: [],
            })),
            { metadata: { id, requestId, state: 'pending', kind: 'message', channel: 'chat', steer: false, editing: false,
              ...(legacyTriggers ? { options: target === held ? { maintenance_agent: 'held-clock' }
                : { session_trigger: 'done-clock', maintenance_agent: 'done-clock' } } : {}) },
              text, createdAt: now, files: attachments, comments: target === held ? heldComments : completedComments },
            ...(guide ? [{
              metadata: { id: oldGuide.id, requestId: oldGuide.requestId, state: 'pending' as const, kind: 'message' as const,
                channel: 'chat' as const, steer: true, editing: false },
              text: oldGuide.text, createdAt: now + 1, files: [files[1]!], comments: [],
            }] : []),
          ] },
          receipts: [{ id, requestId, source: 'outbox', delivered: null },
            ...(guide ? [{ id: oldGuide.id, requestId: oldGuide.requestId, source: 'outbox' as const, delivered: null }] : []),
            ...controls.map(entry => ({ id: entry.id, requestId: entry.requestId, source: 'outbox' as const, delivered: null }))],
        })
      }
      writer.add({
        session: { ...unstarted, folder: folder.id, name: unstarted.id, parent: null, status: 'idle', archived: false,
          updatedAt: now, memoCount: 0, queueCount: 0 }, folder, messages: [], receipts: [],
        outbox: { state: { manualPaused: false, hasDeliveryMetadata: true, failedTurn: false, settings: {},
          turnStatus: null, autoplan: false }, rows: [] },
      })
      writer.seal(createHash('sha256').update(JSON.stringify(evidence)).digest('hex'))
    } finally { repo.close() }
    return { manifest: evidence, result: undefined }
  })
  await stageLegacyAcl(batch, acl, { target: host, accounts: [], superuserOnly: [folder.id] }, {})
  await stageLegacyHostedTakeover(acl, native, true, [], {})
  await activateLegacyHostedTakeover(native, host)
  const database = join(native, databaseName('native'))
  const repo = new Repository(database, false, false, true, true, host, 'native-takeover')
  let importedItem: string, heldItem: string
  let promptAt: unknown
  let latest: unknown
  try {
    const head = repo.conversation(old, viewer).queue[0]!
    importedItem = head.id
    heldItem = repo.conversation(held, viewer).queue.find(item => item.legacy?.id === legacyHeldId)!.id
    if (withControls) {
      const first = repo.conversation(held, viewer).queue[0]!
      assert.equal(first.legacy?.id, oldControls[0].id)
      repo.reconcileDelivery(held, first.id, 'restore-queue', first.deliveryEvidence!.revision, 'Fixture evidence', viewer)
      repo.setQueuePaused(held, false, viewer)
      assert.deepEqual(repo.applyNextQueueControl(), held)
      repo.setQueuePaused(held, true, viewer)
      const pause = repo.conversation(held, viewer).queue[0]!
      assert.equal(pause.legacy?.id, oldControls[1].id)
      repo.reconcileDelivery(held, pause.id, 'restore-queue', pause.deliveryEvidence!.revision, 'Fixture evidence', viewer)
      const lease = repo.beginQueueEdit(held, pause.id, viewer)
      repo.saveQueueControl(held, pause.id, lease.token, { kind: 'pause', resumeAt: 1_950_000_000_000 }, viewer)
    }
    assert.equal(head.deliveryEvidence?.checkpoint, 'undelivered')
    repo.reconcileDelivery(old, head.id, 'restore-queue', head.deliveryEvidence!.revision, 'Fixture evidence', viewer)
    repo.setQueuePaused(old, false, viewer)
    assert.equal(repo.claim()?.item.id, head.id)
    repo.settle(old, head.id, { text: '接管后完成', model: 'codex-default', nativeId: 'fixture-native-thread' })
    promptAt = repo.db.prepare('SELECT created FROM messages WHERE id=?').get(head.id)?.created
    latest = repo.db.prepare("SELECT id FROM messages WHERE session=? AND role='assistant' ORDER BY seq DESC LIMIT 1").get(keyOf(old))?.id
    const uploads = changedUploadType ? [{ ...files[1]!, type: 'application/octet-stream' }] : attachments
    repo.submit('fresh-turn-01', { draft: { ...fresh, folder: folder.id, parent: null } }, withFiles ? '' : '新会话问题', uploads, viewer,
      withRuntime ? { requestedCwd: root, resolveCwd: value => value, allowed: ['codex-default'], defaultModel: 'codex-default' } : undefined)
    assert.equal(repo.claim()?.item.id, 'fresh-turn-01')
    repo.settle(fresh, 'fresh-turn-01', { text: '新会话回答', model: 'codex-default', nativeId: 'fresh-native-thread' })
    if (withFiles) {
      const { name, type, bytes } = files[0]!
      const id = 'reply-file-fixture'
      repo.db.prepare('INSERT INTO attachments VALUES (?,?,?,?)').run(id, name, type, bytes)
      repo.db.prepare('INSERT INTO attachment_owners VALUES (?,?)').run(id, keyOf(fresh))
      repo.db.prepare("UPDATE messages SET text='',attachments=? WHERE session=? AND role='assistant'")
        .run(JSON.stringify([{ id, name, type, size: bytes.length }]), keyOf(fresh))
    }
    const pins = { allowed: ['codex-default'], defaultModel: 'codex-default', allowedEfforts: ['low', 'high'] }
    if (withRuntime) {
      repo.setSessionOptions(old, { model: null, effort: 'high', ...(switchSupplier ? { supplier: 'backup' } : {}) }, viewer)
      repo.setSessionOptions(fresh, { model: 'next-model' }, viewer)
      repo.setSessionOptions(unstarted, { model: 'selected-model' }, viewer)
      repo.db.prepare('UPDATE legacy_session_permissions SET mode=? WHERE session=?').run('workspace-write', keyOf(old))
      repo.db.prepare('INSERT INTO session_locations VALUES (?,?)').run(keyOf(old), root)
    }
    repo.submit('pending-new-01', { session: old }, withFiles ? '' : 'pending-new-01', attachments, viewer, pins)
    repo.submit('pending-new-02', { session: old }, 'pending-new-02', [], viewer, pins)
    repo.orderQueued(old, ['pending-new-02', 'pending-new-01'], viewer)
    if (withControls) {
      repo.addQueueControl(fresh, 'settled-model-01', { kind: 'model', model: 'cutover-new-model' }, undefined, viewer)
      assert.deepEqual(repo.applyNextQueueControl(), fresh)
      repo.addQueueControl(fresh, 'settled-pause-01', { kind: 'pause', resumeAt: Date.now() - 1000 }, undefined, viewer)
      assert.deepEqual(repo.applyNextQueueControl(), fresh)
      repo.addQueueControl(fresh, 'removed-model-01', { kind: 'model', model: 'never-applied' }, undefined, viewer)
      repo.removeQueued(fresh, 'removed-model-01')
      repo.setQueuePaused(fresh, true, viewer)
      repo.addQueueControl(old, 'pending-pause-01', { kind: 'pause', resumeAt: Date.now() + 600_000 },
        { anchor: 'pending-new-02', side: 'before' }, viewer)
      const edit = repo.beginQueueEdit(old, 'pending-pause-01', viewer)
      repo.saveQueueControl(old, 'pending-pause-01', edit.token, { kind: 'pause', resumeAt: null }, viewer)
      repo.addQueueControl(old, 'pending-model-01', { kind: 'model', model: null, effort: 'high' },
        { anchor: 'pending-new-02', side: 'after' }, viewer)
      repo.db.prepare('DELETE FROM queue_control_history WHERE item=?').run('pending-model-01')
    }
    if (!withRuntime) repo.submit('unstarted-prompt-01', { session: unstarted }, '旧版缺少原生历史', [], viewer)
  } finally { repo.close() }
  const select = (targets: SessionRef[]) => writeFile(selection, JSON.stringify(targets))
  await select([old, held, fresh])
  const snapshot = async (name: string) => {
    const path = join(root, name)
    await backupWorkspace('native', native, path)
    return path
  }
  return { acl, batch, database, selection, select, snapshot, output, importedItem, heldItem, legacyHeldId, promptAt, latest, mapping }
}

test('recovery CLI exports sealed history and both queue sources in stable order', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-'))
  const source = await fixture(root.path)
  const stopped = await source.snapshot('backup')
  const args = [cli, 'export-legacy-web-rollback', source.acl, source.batch, stopped, source.selection, source.output, '--source-stopped']
  await assert.rejects(execute(process.execPath, args.slice(0, -1), { windowsHide: true }))
  const { stdout } = await execute(process.execPath, args, { windowsHide: true })
  assert.deepEqual(JSON.parse(stdout), { node: 'synthetic-old-node', sessions: 3, completed: 2, queued: 3 })
  const initial = await readFile(source.output, 'utf8')
  const wire = JSON.parse(initial)
  assert.equal(wire.format, 'lingnet-web-session-rollback-v1')
  assert.equal(wire.node, 'synthetic-old-node')
  const [created, waiting, existing] = wire.sessions
  assert.deepEqual(wire.sessions.map((session: { id: string }) => session.id), [fresh.id, held.id, old.id])
  assert.equal(created.base, null)
  assert.equal(created.completed[0].requestId, 'fresh-turn-01')
  assert.equal(created.completed[0].messages[0].id, 'fresh-turn-01')
  assert.deepEqual(waiting.queue, [{ id: heldQueueId, requestId: heldRequestId, text: '旧队列仍未投递', createdAt: now }])
  assert.equal(existing.base, 5)
  const [turn] = existing.completed
  assert.equal(turn.id, oldQueueId)
  assert.equal(turn.requestId, oldRequestId)
  assert.deepEqual(turn.messages.map((message: { id: string }) => message.id), [source.importedItem, source.latest])
  assert.equal(turn.messages[0].createdAt, source.promptAt)
  assert.deepEqual(existing.queue.map((item: { id: string }) => item.id), ['pending-new-02', 'pending-new-01'])

  await source.select([fresh, held, old])
  await execute(process.execPath, args, { windowsHide: true })
  assert.equal(await readFile(source.output, 'utf8'), initial)
  await source.select([old])
  await assert.rejects(execute(process.execPath, args, { windowsHide: true }), /输出已存在且内容不同/)
  assert.equal(await readFile(source.output, 'utf8'), initial)
  await writeFile(source.selection, JSON.stringify({ sessions: [old], nativeContinuity: true }))
  const nativeOutput = join(root.path, 'native-rollback.json')
  await execute(process.execPath, [...args.slice(0, -2), nativeOutput, '--source-stopped'], { windowsHide: true })
  const native = JSON.parse(await readFile(nativeOutput, 'utf8'))
  assert.equal(native.sessions[0]?.prefixSha256, 'a'.repeat(64))
  assert.equal(native.sessions[0]?.prefixToolSha256, 'b'.repeat(64))
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  await assert.rejects(execute(process.execPath, args, { windowsHide: true }), /要求全量目录封存/)
})

test('scheduled web rollback preserves delivery times and original receipts across edits and settlement', {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-schedule-'))
  const source = await fixture(root.path)
  const start = Date.now() + 120_000
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try {
    repo.setQueuePaused(old, true, viewer)
    repo.setQueuePaused(unstarted, true, viewer)
    const inherited = repo.conversation(held, viewer).queue[0]!
    repo.reconcileDelivery(held, inherited.id, 'restore-queue', inherited.deliveryEvidence!.revision, '原回执未送达', viewer)
    const inheritedEdit = repo.beginQueueEdit(held, inherited.id, viewer)
    repo.saveQueueEdit(held, inherited.id, inheritedEdit.token,
      { text: inherited.text, retain: [], files: [], notBefore: start + 45_000 }, viewer)
    repo.submit('scheduled-completed', { session: fresh }, '到点完成', [], viewer, { allowed: [], notBefore: start })
    assert.equal(repo.claim(start - 1), undefined)
    assert.equal(repo.claim(start)?.item.id, 'scheduled-completed')
    repo.settle(fresh, 'scheduled-completed', { text: '已完成且无需重发', model: 'fixture', nativeId: 'fixture-fresh-native' })
    repo.submit('scheduled-edited', { session: fresh }, '修改发送时间', [], viewer, { allowed: [], notBefore: start + 60_000 })
    const newEdit = repo.beginQueueEdit(fresh, 'scheduled-edited', viewer)
    repo.saveQueueEdit(fresh, 'scheduled-edited', newEdit.token,
      { text: '修改发送时间', retain: [], files: [], notBefore: start + 95_000 }, viewer)
    repo.submit('scheduled-cleared', { session: fresh }, '解除定时', [], viewer, { allowed: [], notBefore: start + 120_000 })
    const cleared = repo.beginQueueEdit(fresh, 'scheduled-cleared', viewer)
    repo.saveQueueEdit(fresh, 'scheduled-cleared', cleared.token,
      { text: '解除定时', retain: [], files: [], notBefore: null }, viewer)
  } finally { repo.close() }
  await source.select([held, fresh])
  const stopped = await source.snapshot('scheduled-backup')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(sessions.find((entry: SessionRef) => entry.id === held.id).queue, [{
    id: heldQueueId, requestId: heldRequestId, text: '旧队列仍未投递', createdAt: now,
    notBefore: start + 45_000, expectedNotBefore: 0,
  }])
  const native = sessions.find((entry: SessionRef) => entry.id === fresh.id)
  assert.partialDeepStrictEqual(native.completed.at(-1), { id: 'scheduled-completed', submittedNotBefore: start })
  assert.partialDeepStrictEqual(native.queue[0], { id: 'scheduled-edited', submittedNotBefore: start + 60_000,
    notBefore: start + 95_000 })
  assert.partialDeepStrictEqual(native.queue[1], { id: 'scheduled-cleared', submittedNotBefore: start + 120_000 })
  assert.equal(native.queue[1].notBefore, undefined)
  const { stdout } = await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
    source.output, join(root.path, 'legacy-target')], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
  assert.deepEqual(JSON.parse(stdout), { sessions: 2, completed: 2, queued: 3, alreadyApplied: false })
})

test('rollback preserves ordered pending legacy and browser guides, and refuses an unsettled guide', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-browser-guide-rollback-'))
  const source = await fixture(root.path, false, false, false, false, false, undefined, false, [], [], false, true)
  await source.select([old])
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try {
    const id = 'browser-guide-01', next = 'browser-guide-02'
    repo.setQueuePaused(old, true, viewer)
    const baseline = repo.conversation(old, viewer).queue.find(row => row.legacy?.id === oldGuide.id)!
    repo.reconcileDelivery(old, baseline.id, 'restore-queue', baseline.deliveryEvidence!.revision, '原引导未投递', viewer)
    const options = { allowed: ['codex-default'], defaultModel: 'codex-default', allowedEfforts: ['low', 'high'], legacyBrowserGuide: true as const }
    repo.submit(id, { session: old }, '原浏览器的引导', [files[0]!], viewer, options)
    repo.submit(next, { session: old }, '浏览器后续引导', [], viewer, options)
    const pending = await source.snapshot('guide-pending')
    const pendingOutput = join(root.path, 'pending.json')
    await exportLegacyWebRollback(source.acl, source.batch, pending, source.selection, pendingOutput, true)
    const pendingEntry = JSON.parse(await readFile(pendingOutput, 'utf8')).sessions[0]
    assert.deepEqual(pendingEntry.queue.filter((row: { guide?: string }) => row.guide)
      .map(({ id, requestId, guide }: { id: string; requestId: string; guide: string }) => [id, requestId, guide]),
    [[oldGuide.id, oldGuide.requestId, 'legacy'], [id, id, 'new'], [next, next, 'new']])
    assert.deepEqual(pendingEntry.queuePause, { expected: true, paused: true })
    assert.equal(repo.claim()?.item.id, baseline.id)
    const running = await source.snapshot('guide-running')
    await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, running, source.selection,
      join(root.path, 'running.json'), true), /尚未结算|未决投递/)
    repo.settle(old, baseline.id, { text: '旧引导已完成', model: 'codex-default', nativeId: 'fixture-native-thread' })
    assert.equal(repo.claim()?.item.id, id)
    repo.settle(old, id, { text: '引导已经完成', model: 'codex-default', nativeId: 'fixture-native-thread' })
    const settled = await source.snapshot('guide-settled')
    await exportLegacyWebRollback(source.acl, source.batch, settled, source.selection, source.output, true)
    const wire = JSON.parse(await readFile(source.output, 'utf8'))
    const entry = wire.sessions[0]
    assert.equal(entry.id, old.id)
    assert.deepEqual(entry.completed.find((turn: { id: string }) => turn.id === id).messages.map((message: { text: string }) => message.text),
      ['原浏览器的引导', '引导已经完成'])
    assert.equal(entry.queue.some((row: { id: string }) => row.id === id), false)
    assert.equal(entry.completed.find((turn: { id: string }) => turn.id === oldGuide.id).guide, 'legacy')
    assert.equal(entry.queue.find((row: { id: string }) => row.id === next).guide, 'new')
    assert.deepEqual(entry.queuePause, { expected: true, paused: true })
    repo.setQueuePaused(old, false, viewer)
    const open = await source.snapshot('guide-unpaused')
    const openOutput = join(root.path, 'unpaused.json')
    await exportLegacyWebRollback(source.acl, source.batch, open, source.selection, openOutput, true)
    const openEntry = JSON.parse(await readFile(openOutput, 'utf8')).sessions[0]
    assert.deepEqual(openEntry.queuePause, { expected: true, paused: false })
    if (receiverRoot && receiverPython) {
      const cases: [string, string, { completed: unknown[]; queue: unknown[] }][] = [
        [pendingOutput, 'legacy-guide-pending', pendingEntry], [source.output, 'legacy-guide-mixed', entry],
        [openOutput, 'legacy-guide-open', openEntry],
      ]
      for (const [filename, target, view] of cases) {
        const result: { stdout: string } = await execute(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
          filename, join(root.path, target)], {
          windowsHide: true, env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' },
        })
        assert.deepEqual(JSON.parse(result.stdout), { sessions: 1, completed: view.completed.length, queued: view.queue.length, alreadyApplied: false })
      }
    }
  } finally { repo.close() }
})

test('whole web rollback derives changed scope from a complete directory and blocks unsupported writes', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-scope-'))
  const source = await fixture(root.path, true, false, true, false, false, null, true)
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('full')
  const result = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.deepEqual(result, { node: 'synthetic-old-node', sessions: 3, allWebChanges: true, completed: 2, queued: 2 })
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(wire.sessions.map((row: SessionRef) => row.id), [fresh.id, old.id, unstarted.id].sort())
  assert.equal(wire.sessions.some((row: SessionRef) => row.id === held.id), false)

  const db = new DatabaseSync(source.database)
  try {
    db.prepare('INSERT INTO personal_cards VALUES (?,?,?,?,?,?)')
      .run('fixture-admin', keyOf(held), 'unknown-kind', 'card-outside-scope', '不应在切回时丢失的卡片', now)
  } finally { db.close() }
  const unsupported = await source.snapshot('unsupported')
  const blocked = join(root.path, 'blocked.json')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, unsupported, source.selection, blocked, true),
    /不支持的变更 personal_cards/)
  await assert.rejects(lstat(blocked), { code: 'ENOENT' })
  const unmapped = new DatabaseSync(source.database)
  try { unmapped.prepare("UPDATE personal_cards SET kind='memo'").run() } finally { unmapped.close() }
  const withoutOwner = await source.snapshot('unmapped-owner')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, withoutOwner, source.selection, blocked, true),
    /缺少封存的旧账号映射/)
  await assert.rejects(lstat(blocked), { code: 'ENOENT' })
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true, sessions: [old] }))
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, blocked, true), /不能混用手工选择/)
})

test('whole rollback carries stopped terminal queues, barriers, guides and original browser receipts', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-terminal-web-rollback-'))
  const source = await fixture(root.path, true, false, true, false, false, null, true)
  const db = new DatabaseSync(source.database)
  const tab = { ai: 'claude-code', id: 'local-iterm-original-tab' } as const
  const origin = 'original-terminal-thread'
  const latest = 'successor-terminal-thread'
  try {
    const history = new TerminalHistory(db)
    history.observe(tab, origin)
    history.remember({ ...tab, name: '交接中的终端', folder: 'local-claude-terminals', parent: null,
      status: 'idle', liveTerminal: 'iterm2', updatedAt: now, archived: false, memoCount: 0, queueCount: 0 }, latest)
    const live = { async checkpoint() { return undefined }, async acknowledged() { return false }, async write() { return false } }
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live, Date.now, new TerminalImageFiles(root.path))
    outbox.enqueue(tab, 'terminal-review', '待核对的输入', [], { owner: 'fixture-owner', source: origin, digest: '1'.repeat(64), paused: false })
    db.prepare('INSERT INTO terminal_deliveries VALUES (?,?,?,?,?)')
      .run('terminal-queue:terminal-review:0', keyOf(tab), 'a'.repeat(64), 'uncertain', 0)
    outbox.enqueue(tab, 'terminal-pending', '图片原文', terminalImages([files[1]!]),
      { owner: 'fixture-owner', source: origin, digest: '2'.repeat(64), paused: false })
    outbox.editMessage(tab, 'terminal-pending', 'browser-edit', 'start')
    outbox.editMessage(tab, 'terminal-pending', 'browser-edit', 'save', { text: '图片', retain: [0], files: [] })
    assert.equal(outbox.browserReceipt('terminal-pending', {
      owner: 'fixture-owner', source: origin, digest: '2'.repeat(64),
    }), true)
    outbox.changeComment(tab, 'terminal-pending', 'browser-note', 'create', { remark: '浏览器待发批注', tag: '图片' }, '原用户')
    outbox.enqueue(tab, 'terminal-retired', '已移除的输入', [], { owner: 'fixture-owner', source: origin, digest: '3'.repeat(64), paused: false })
    outbox.remove(tab, 'terminal-retired')
    outbox.enqueue(tab, 'terminal-guide', '浏览器原引导', [],
      { owner: 'fixture-owner', source: origin, digest: '4'.repeat(64), paused: false })
    outbox.guideMessage(tab, 'terminal-guide')
    assert.equal(outbox.browserReceipt('terminal-guide', {
      owner: 'fixture-owner', source: origin, digest: '4'.repeat(64),
    }), true)
    outbox.setPauseControl(tab, 'native-pause', now, false)
    outbox.enqueue(tab, 'native-guide', '二代引导', [], undefined, true)
    outbox.enqueue(tab, 'native-pending', '二代普通\r\n消息', [])
    outbox.changeComment(tab, 'native-pending', 'native-note', 'create', { remark: '新消息批注' })
    db.prepare("UPDATE terminal_queue SET state='sending' WHERE id='native-pending'").run()
    db.prepare('INSERT INTO terminal_deliveries VALUES (?,?,?,?,?)')
      .run('terminal-queue:native-pending:0', keyOf(tab), 'b'.repeat(64), 'retryable', 0)
    outbox.enqueue(tab, 'native-removed', '二代已删除消息', [])
    outbox.remove(tab, 'native-removed')
  } finally { db.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('terminal-stopped')
  const summary = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(summary.terminalChanges, 7)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(wire.terminalChanges.map(({ id, session, disposition }: { id: string; session: string; disposition: string }) =>
    [id, session, disposition]), [['terminal-review', latest, 'review'], ['terminal-pending', latest, 'pending'],
    ['terminal-retired', latest, 'retired'], ['terminal-guide', latest, 'pending'], ['native-pause', latest, 'pending'], ['native-guide', latest, 'pending'],
    ['native-pending', latest, 'pending']])
  assert.deepEqual(Buffer.from(wire.terminalChanges[1].attachments[0].base64, 'base64'), files[1]!.bytes)
  assert.equal(wire.terminalChanges[1].text, '图片[Image #1]')
  assert.partialDeepStrictEqual(wire.terminalChanges[1].comments, [{ id: 'browser-note', remark: '浏览器待发批注', tag: '图片', author: '原用户' }])
  assert.equal(wire.terminalChanges[3].steer, true)
  assert.equal(wire.terminalChanges[4].pauseAt, now)
  assert.equal(wire.terminalChanges[5].steer, true)
  assert.equal(wire.terminalChanges[6].text, '二代普通\n消息')
  assert.partialDeepStrictEqual(wire.terminalChanges[6].comments, [{ id: 'native-note', remark: '新消息批注' }])
  if (receiverRoot && receiverPython) {
    const { stdout } = await execute(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      source.output, join(root.path, 'legacy')], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    assert.equal(JSON.parse(stdout).terminalChanges, 7)
  }
})

test('native terminal rollback needs a recorded thread and refuses to merge independent queues', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const live = { async checkpoint() { return undefined }, async acknowledged() { return false }, async write() { return false } }
    const history = new TerminalHistory(db)
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live)
    const first = { ai: 'claude-code', id: 'local-iterm-first' } as const
    const second = { ai: 'claude-code', id: 'local-iterm-second' } as const
    outbox.enqueue(first, 'native-first', '第一条', [])
    assert.throws(() => projectLegacyTerminalRollback(db, { remaining: 1000 }), /证据不完整/)
    for (const target of [first, second]) {
      history.remember({ ...target, name: target.id, folder: 'local-claude-terminals', parent: null, status: 'idle',
        liveTerminal: 'iterm2', updatedAt: now, archived: false, memoCount: 0, queueCount: 0 }, 'shared-thread')
    }
    outbox.changeComment(first, 'native-first', 'settled-note', 'create', { remark: '已发消息批注' })
    db.prepare("UPDATE terminal_queue SET state='done',sent=? WHERE id='native-first'").run(now)
    assert.throws(() => projectLegacyTerminalComments(db), /已发终端批注缺少一代正文回切证明/)
    db.prepare("UPDATE terminal_queue SET state='pending',sent=0 WHERE id='native-first'").run()
    outbox.enqueue(second, 'native-second', '第二条', [])
    assert.throws(() => projectLegacyTerminalRollback(db, { remaining: 1000 }), /多个终端标签/)
  } finally { db.close() }
})

test('whole rollback restores settled terminal notes to the exact legacy messages and never resends', {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-settled-terminal-rollback-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  const claude = join(root.path, 'claude-home')
  const project = join(claude, 'projects', 'fixture')
  const tab = { ai: 'claude-code', id: 'local-iterm-annotated' } as const
  const thread = 'annotated-original', successor = 'annotated-successor'
  const record = (sessionId: string, uuid: string, content: unknown) => JSON.stringify({ type: 'user', sessionId, uuid,
    message: { content }, timestamp: '2026-11-28T08:00:00.000Z', cwd: 'C:/fixture' })
  const text = '再核对一次'
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: files[1]!.bytes.toString('base64') } }
  const earlier = record(thread, 'earlier', text)
  const actual = record(thread, 'delivered-text', [image, { type: 'text', text }])
  const onlyImage = record(thread, 'delivered-image', [image])
  await mkdir(project, { recursive: true })
  await writeFile(join(project, thread + '.jsonl'), [earlier, actual, onlyImage, ''].join('\n'))
  await writeFile(join(project, successor + '.jsonl'), record(successor, 'newer', text) + '\n')
  const db = new DatabaseSync(source.database)
  try {
    const history = new TerminalHistory(db)
    history.observe(tab, thread)
    history.remember({ ...tab, folder: 'local-claude-terminals', name: '终端批注', parent: null, status: 'idle',
      liveTerminal: 'iterm2', updatedAt: now, archived: false, memoCount: 0, queueCount: 0 }, successor)
    const live = { async checkpoint() { return undefined }, async acknowledged() { return false }, async write() { return false } }
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live, () => now, new TerminalImageFiles(root.path))
    const terminals = new LiveClaudeTerminals(claude, undefined, () => true, history)
    const attachments = terminalImages([files[1]!])
    const offsets = [Buffer.byteLength(earlier) + 1, Buffer.byteLength(earlier + '\n' + actual) + 1]
    for (const [index, line] of [actual, onlyImage].entries()) {
      const item = 'settled-terminal-' + index
      const content = index === 0 ? text : '[Image #1]'
      outbox.enqueue(tab, item, content, attachments)
      outbox.changeComment(tab, item, 'settled-comment-' + index, 'create', { remark: '原终端批注 ' + index, tag: '核对' }, '原作者')
      const offset = offsets[index]!
      const link = await terminals.locateCommentRecord(tab, thread, offset, content, attachments.map(image => image.digest))
      assert.ok(link)
      assert.deepEqual(link, { offset, message: index ? 'delivered-image.0' : 'delivered-text.0',
        sha256: createHash('sha256').update(line).digest('hex') })
      db.prepare("UPDATE terminal_queue SET state='done', sent=?, thread=?,offset=? WHERE id=?").run(now, thread, offset, item)
      db.prepare('INSERT INTO terminal_deliveries VALUES (?,?,?,?,?)')
        .run(`terminal-queue:${item}:0`, keyOf(tab), 'a'.repeat(64), 'delivered', 0)
      db.prepare('INSERT INTO terminal_queue_comment_links VALUES (?,?,?,?,?,?)')
        .run(item, tab.id, thread, link.offset, link.message, link.sha256)
    }
  } finally { db.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('settled-terminal-stopped')
  const summary = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(summary.terminalCommentChanges, 2)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  assert.ok(wire.terminalChanges.every(({ disposition, session }: { disposition: string; session: string }) =>
    disposition === 'retired' && session === successor))
  assert.ok(wire.terminalCommentChanges.every(({ thread: session }: { thread: string }) => session === thread))
  const { stdout } = await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
    source.output, join(root.path, 'legacy')], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1', LINGNET_TEST_TERMINAL_TRANSCRIPTS: claude } })
  assert.equal(JSON.parse(stdout).terminalCommentChanges, 2)
})

for (const state of ['pending', 'completed'] as const) test(`terminal parallel rollback preserves a ${state} branch and retires its original receipts`, async t => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-terminal-branch-rollback-'))
  const batch = join(root.path, 'batch'), acl = join(root.path, 'acl'), native = join(root.path, 'native')
  const selection = join(root.path, 'selection.json'), output = join(root.path, 'rollback.json')
  const mapping = join(root.path, 'suppliers.json')
  await writeFile(mapping, JSON.stringify({ 'claude-code': { 'legacy-branch-supplier': 'branch_supplier' } }))
  const supplierMappingDigest = legacySupplierMappingDigest(await readLegacySupplierMapping(mapping))
  const evidence = { format: 'lingnet-legacy-history-batch-v1', folderSources: 1,
    folders: [{ source: folder, acl: { owner: '', configured: false, grants: { manage: [], edit: [], read: [] } } }],
    completeDirectory: true, fullWebFolders: [folder.id],
    sessions: [{ source: unstarted, messages: 0, records: 0, historyState: 'registered-without-transcript', receipts: { count: 0 } }],
    messages: 0, attachments: 0, outboxItems: 0, supplierSessions: 0,
    supplierMappingDigest, supplierSourceDigest: '2'.repeat(64),
    sourceNode: 'synthetic-old-node', deliverySourceSha256: '1'.repeat(64) }
  await writeCandidate(batch, async database => {
    const repo = new Repository(database)
    try {
      const writer = repo.beginLegacyBatch()
      writer.add({
        session: { ...unstarted, folder: folder.id, name: unstarted.id, parent: null, status: 'idle', archived: false,
          updatedAt: now, memoCount: 0, queueCount: 0 }, folder, messages: [], receipts: [],
        outbox: { state: { manualPaused: false, hasDeliveryMetadata: true, failedTurn: false, settings: {},
          turnStatus: null, autoplan: false }, rows: [] },
      })
      writer.seal(createHash('sha256').update(JSON.stringify(evidence)).digest('hex'))
    } finally { repo.close() }
    return { manifest: evidence, result: undefined }
  })
  await stageLegacyAcl(batch, acl, { target: host, accounts: [], superuserOnly: [folder.id] }, {})
  await stageLegacyHostedTakeover(acl, native, true, [], {})
  await activateLegacyHostedTakeover(native, host)
  const database = join(native, databaseName('native'))
  const repo = new Repository(database, false, false, true, true, host, 'native-takeover')
  const tab = { ai: 'claude-code', id: 'local-iterm-branch-rollback' } as const
  const thread = 'native-terminal-branch-source'
  const nativeId = 'b1277c16-404e-4013-8efd-8907b934b946'
  const sources = state === 'pending' ? [
    { id: 'terminal-branch-original', text: '原始终端请求 [Image #1]', files: [files[1]!.name] },
    { id: 'terminal-branch-companion', text: '原始终端补充' },
  ] : [{ id: 'terminal-branch-settled', text: '另一项原始终端请求' }]
  const task = '独立任务', reply = '独立任务答复', note = '来自原终端的批注'
  const model = 'claude-sonnet-4-6'
  const supplier = state === 'pending' ? 'branch_supplier' : undefined
  const digest = '3'.repeat(64)
  let branch: SessionRef, item: string
  try {
    new TerminalHistory(repo.db).remember({ ...tab, name: '源终端', folder: 'local-claude-terminals', parent: null,
      status: 'idle', liveTerminal: 'iterm2', updatedAt: now, archived: false, memoCount: 0, queueCount: 0 }, thread)
    const outbox = new TerminalOutbox(repo.db, new TerminalDelivery(repo.db), {
      async checkpoint() { return { thread, idle: true, offset: 0 } }, async acknowledged() { return false },
      async write() { assert.fail('来源消息不能再次派发') },
    }, undefined, new TerminalImageFiles(join(root.path, 'branch-images')))
    const plans = new TerminalQueuePlans(repo.db, true)
    for (const input of sources) {
      outbox.enqueue(tab, input.id, input.text, input.files ? terminalImages([files[1]!]) : [],
        { owner: viewer.id, source: thread, digest, paused: false })
    }
    outbox.changeComment(tab, sources[0]!.id, 'source-note', 'create', { remark: note, tag: '核对' }, viewer.name)
    const applied = plans.apply(tab, thread, plans.capture(tab), [], [{ ids: sources.map(input => input.id), task }],
      (task, originals) => repo.createTerminalPlanBranch(task, originals, { cwd: root.path, model, effort: 'high', supplier,
        catalog: { models: [model], defaultModel: model, efforts: ['high'] } }))
    assert.ok(typeof applied === 'object' && applied.branches.length === 1)
    assert.deepEqual(outbox.list(tab), [])
    branch = applied.branches[0]!.session
    const queued = repo.conversation(branch, viewer).queue[0]!
    item = queued.id
    assert.deepEqual(queued.planSources, sources)
    if (state === 'completed') {
      const work = repo.claim()
      assert.ok(work)
      assert.equal(keyOf(work.target), keyOf(branch))
      assert.equal(work.item.id, item)
      repo.settle(branch, item, { text: reply, model: 'fixture', nativeId })
      assert.equal(repo.conversation(branch, viewer).session.archived, true)
    }
  } finally { repo.close() }
  await writeFile(selection, JSON.stringify({ allWebChanges: true }))
  const stopped = join(root.path, 'terminal-branch-stopped')
  await backupWorkspace('native', native, stopped)
  const exportBundle = () => exportLegacyWebRollback(acl, batch, stopped, selection, output, true, mapping)
  if (state === 'pending') {
    {
      using db = new DatabaseSync(database)
      db.prepare('UPDATE terminal_queue_images SET bytes=? WHERE item=?')
        .run(Buffer.from('变动后的图片内容'), sources[0]!.id)
    }
    await assert.rejects(backupWorkspace('native', native, join(root.path, 'tampered-source-image')), /终端排程原始附件摘要不一致/)
  } else {
    await assert.rejects(exportBundle(), /已完成的终端并行会话需一并回切原生历史/)
    await assert.rejects(lstat(output), { code: 'ENOENT' })
    await writeFile(selection, JSON.stringify({ allWebChanges: true, nativeContinuity: true }))
  }
  await exportBundle()
  const wire = JSON.parse(await readFile(output, 'utf8'))
  assert.equal(wire.sessions.length, 1)
  const [{ id, automatic, ai, folder: group, base, planSources, queue, completed, runtime }] = wire.sessions
  assert.deepEqual({ id, automatic, ai, group, base, planSources },
    { id: branch.id, automatic: true, ai: branch.ai, group: 'local-terminal-plans', base: null, planSources: sources })
  assert.deepEqual(runtime, { expected: {}, changes: { model, effort: 'high', cwd: root.path,
    ...(supplier ? { resource: 'legacy-branch-supplier' } : {}) } })
  let nativeArgs: string[] = []
  let toolProof: string | undefined
  const legacyClaudeHome = join(root.path, 'legacy-claude-home')
  await mkdir(legacyClaudeHome)
  if (state === 'pending') {
    assert.deepEqual(completed, [])
    assert.equal(queue.length, 1)
    assert.deepEqual([queue[0].id, queue[0].text], [item, task])
    assert.deepEqual(queue[0].attachments.map(({ name, base64 }: { name: string; base64: string }) => [name, base64]),
      [[files[1]!.name, files[1]!.bytes.toString('base64')]])
    const [comment] = wire.queueCommentChanges
    assert.deepEqual([comment.ai, comment.id, comment.item, comment.current.remark], [ai, id, item, note])
  } else {
    assert.deepEqual(queue, [])
    assert.equal(completed.length, 1)
    const [turn] = completed
    assert.equal(turn.id, item)
    assert.deepEqual(turn.messages.map(({ text }: { text: string }) => text), [task, reply])
    const [comment] = wire.commentChanges
    assert.deepEqual([comment.ai, comment.id, comment.message, comment.current.remark], [ai, id, turn.messages[0].id, note])
    const claudeHome = join(root.path, 'native-claude-home'), project = join(claudeHome, 'projects', 'fixture')
    await mkdir(project, { recursive: true })
    const promptId = randomUUID()
    const tool = { type: 'tool_use', id: 'toolu_rollback_read', name: 'Read', input: { file_path: '隔离文件.txt' } }
    const toolOutput = '隔离工具结果📎'.repeat(120) + '原始尾部'
    toolProof = JSON.stringify({ id: tool.id, name: tool.name, input: tool.input,
      sha256: createHash('sha256').update(toolOutput).digest('hex') })
    const callId = randomUUID(), resultId = randomUUID()
    const timestamp = new Date(turn.messages[0].createdAt).toISOString()
    const record = (role: string, uuid: string, parentUuid: string | null, content: object[]) =>
      JSON.stringify({ type: role, sessionId: nativeId, uuid, parentUuid, timestamp, cwd: root.path, message: { role, content } })
    const records = [
      record('user', promptId, null, [{ type: 'text', text: task }]),
      record('assistant', callId, promptId, [tool]),
      record('user', resultId, callId, [{ type: 'tool_result', tool_use_id: tool.id, content: toolOutput, is_error: true }]),
      record('assistant', randomUUID(), resultId, [{ type: 'text', text: reply }]),
    ]
    await writeFile(join(project, nativeId + '.jsonl'), records.join('\n') + '\n')
    const profiles = join(root.path, 'runner-profiles.json'), manifest = join(root.path, 'native-manifest.json')
    await writeFile(profiles, JSON.stringify({ 'claude-code': legacyClaudeHome }))
    const staged = await stageLegacyWebNativeRollback(stopped, output, profiles, manifest, true,
      { LINGNET_CLAUDE_HOME: claudeHome }, acl)
    assert.deepEqual([staged.sessions, staged.threads], [1, 1])
    nativeArgs = [manifest]
  }
  assert.deepEqual(wire.terminalChanges.map(({ id, session, source, disposition, digest }: Record<string, string>) =>
    ({ id, session, source, disposition, digest })),
  sources.map(({ id }) => ({ id, session: thread, source: thread, disposition: 'retired', digest })))

  await t.test('legacy import preserves the embedded branches and retired receipts', { skip: !receiverRoot || !receiverPython }, async () => {
    await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      output, join(root.path, 'legacy-target'), ...nativeArgs], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1', CLAUDE_CONFIG_DIR: legacyClaudeHome,
        LINGNET_TEST_ROLLBACK_TOOL_PROOF: toolProof } })
  })
  if (state === 'pending') {
    await t.test('real Claude dispatches the restored original once across two legacy processes', {
      skip: !receiverRoot || !receiverPython || !process.env.LINGNET_SMOKE_CLAUDE, timeout: 48_000,
    }, () => verifyRolledBackTerminalClaude(join(root.path, 'legacy-target'), legacyClaudeHome, branch.id, item,
      task, files[1]!.bytes, receiverRoot!, receiverPython!))
  }
})

test('terminal model rollback restores applied thread settings and pending controls', {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-terminal-model-rollback-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  const script = join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py')
  const legacy = join(root.path, 'legacy'), copy = join(root.path, 'legacy-copy')
  const python = (args: string[]) => execute(receiverPython!, ['-B', ...args], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
  const { copy_id: copyId } = JSON.parse((await python([script, '--init-terminal-settings', legacy, copy])).stdout)
  const { stdout: exported } = await python(['-m', 'lingnet', '--data-dir', copy, 'export-terminal-outbox'])
  const stoppedSource = await readLegacyTerminalStream(new Response(exported).body!, 'synthetic-old-node', copyId)
  const baseline = { model: 'old-opus', effort: 'low', resource: 'old-supplier' }
  assert.deepEqual(stoppedSource.settings, [{ type: 'settings', session: 'native-model-thread', settings: baseline }])
  assert.deepEqual(stoppedSource.plans, [{ type: 'autoplan', session: 'native-model-thread', settings: baseline }])
  stageLegacyTerminalOutbox(source.database, stoppedSource)
  const tab = { ai: 'claude-code', id: 'local-iterm-model' } as const
  const thread = 'native-model-thread'
  const db = new DatabaseSync(source.database)
  try {
    new TerminalHistory(db).remember({ ...tab, name: '终端模型控制', folder: 'local-claude-terminals', parent: null,
      status: 'idle', liveTerminal: 'iterm2', updatedAt: now, archived: false, memoCount: 0, queueCount: 0 }, thread)
    const live = { async checkpoint() { return { thread, idle: true, offset: 0 } }, async acknowledged() { return false },
      async write() { assert.fail('model control typed into the terminal') } }
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live)
    const plans = new TerminalQueuePlans(db)
    assert.deepEqual(plans.settings(thread).settings, baseline)
    assert.equal(plans.settings('private-model-thread').settings, null)
    plans.set(thread, { ...baseline, effort: 'high' })
    assert.deepEqual(legacyTerminalOutboxSeal(db), stoppedSource.seal)
    assert.deepEqual(outbox.modelSettings(thread), baseline)
    assert.equal(outbox.modelSettings('private-model-thread'), undefined)
    outbox.setModelControl(tab, 'applied-terminal-model', { model: 'opus', effort: 'high' }, false)
    await outbox.tick()
    assert.deepEqual(outbox.modelSettings(thread), { ...baseline, model: 'opus', effort: 'high' })
    db.prepare('UPDATE terminal_model_settings SET settings=? WHERE thread=?').run(JSON.stringify({ model: 'drifted' }), thread)
    assert.throws(() => projectTerminalModelSettings(db), /终端模型设置回切证据不完整/)
    db.prepare('UPDATE terminal_model_settings SET settings=? WHERE thread=?').run(JSON.stringify({ model: 'opus', effort: 'high' }), thread)
    outbox.setModelControl(tab, 'pending-terminal-model', { model: '', resource: 'dedicated' }, false)
    outbox.enqueue(tab, 'after-terminal-model', '稍后派发')
    outbox.pause(tab, true)
  } finally { db.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('terminal-model-stopped')
  const summary = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(summary.terminalModelSettings, 1)
  assert.equal(summary.terminalAutoPlans, 1)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(wire.terminalModelSettings, [{ session: thread, settings: { model: 'opus', effort: 'high' },
    expected: { model: baseline.model, effort: baseline.effort } }])
  assert.deepEqual(wire.terminalAutoPlans, [{ session: thread, expected: baseline, current: { ...baseline, effort: 'high' } }])
  assert.deepEqual(wire.terminalChanges.map((item: { id: string; modelControl?: unknown }) => [item.id, item.modelControl]),
    [['pending-terminal-model', { model: '', resource: 'dedicated' }], ['after-terminal-model', undefined]])
  const { stdout } = await python([script, source.output, legacy])
  assert.equal(JSON.parse(stdout).terminalModelSettings, 1)
})

test('adopted server terminal items roll back against the real stopped legacy queue', {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-inherited-terminal-rollback-'))
  const legacy = join(root.path, 'legacy')
  const copy = join(root.path, 'legacy-stopped')
  const node = 'synthetic-old-node'
  const script = join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py')
  const python = (args: string[]) => execute(receiverPython!, ['-B', ...args], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
  const { copy_id: copyId } = JSON.parse((await python([script, '--init-terminal', legacy, copy])).stdout)
  const { stdout: sealed } = await python(['-m', 'lingnet', '--data-dir', copy, 'export-terminal-outbox'])
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  stageLegacyTerminalOutbox(source.database, await readLegacyTerminalStream(new Response(sealed).body!, node, copyId))
  const tab = { ai: 'claude-code', id: 'local-iterm-adopted' } as const
  const oldThread = 'old-terminal-original'
  const successor = 'old-terminal-successor'
  const db = new DatabaseSync(source.database)
  try {
    const history = new TerminalHistory(db)
    history.observe(tab, oldThread)
    history.remember({ ...tab, name: '待反向移交的终端', folder: 'local-claude-terminals', parent: null, status: 'idle',
      liveTerminal: 'iterm2', updatedAt: now, archived: false, memoCount: 0, queueCount: 0 }, successor)
    const live = { async checkpoint() { return undefined }, async acknowledged() { return false }, async write() { return false } }
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live, Date.now, new TerminalImageFiles(root.path))
    await outbox.adoptLegacy(async () => new Map([[oldThread, tab]]), () => true)
    assert.deepEqual(outbox.modelSettings(oldThread), { effort: 'high', model: 'sealed-terminal-model' })
    const originals = outbox.list(tab).find(item => item.id === 'inherited-review')!.comments!
    const originalNote = originals.find(comment => comment.remark === '原待发批注')!
    const removedNote = originals.find(comment => comment.remark === '准备删除的旧批注')!
    outbox.changeComment(tab, 'inherited-review', originalNote.id, 'edit', { remark: '回切前修改的原批注', tag: '复核' })
    outbox.changeComment(tab, 'inherited-review', removedNote.id, 'remove', {})
    outbox.changeComment(tab, 'inherited-review', 'adopted-note', 'create', { remark: '接管后新增批注' }, '管理账号')
    const inheritedDraft = outbox.list(tab).find(item => item.id === 'inherited-retired')
    assert.equal(inheritedDraft?.state, 'pending')
    assert.ok(inheritedDraft?.editToken)
    outbox.editMessage(tab, 'inherited-retired', inheritedDraft.editToken, 'cancel')
    outbox.remove(tab, 'inherited-retired')
    outbox.review(tab, 'inherited-retry', false)
    outbox.editMessage(tab, 'inherited-retry', 'inherited-edit', 'start')
    outbox.editMessage(tab, 'inherited-retry', 'inherited-edit', 'save', {
      text: '回切前修订', retain: [], files: terminalImages([files[1]!]),
    })
    outbox.guideMessage(tab, 'inherited-retry')
    outbox.editMessage(tab, 'inherited-retry', 'inherited-resumed-edit', 'start')
    outbox.setPauseControl(tab, 'inherited-pause', now, true)
    outbox.pause(tab, false)
    outbox.enqueue(tab, 'native-after-inherited', '接管后新增', [])
    outbox.editMessage(tab, 'native-after-inherited', 'native-edit', 'start')
    outbox.move(tab, 'native-after-inherited', { anchor: 'inherited-retry', side: 'before' })
  } finally { db.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('inherited-terminal-stopped')
  const summary = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(summary.terminalLegacyChanges, 4)
  assert.equal(summary.terminalChanges, 1)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(wire.terminalLegacyChanges.map(({ id, session, disposition }: { id: string; session: string; disposition: string }) =>
    [id, session, disposition]), [['inherited-retired', successor, 'retired'], ['inherited-review', successor, 'review'],
    ['inherited-retry', successor, 'pending'], ['inherited-pause', successor, 'pending']])
  assert.equal(wire.terminalLegacyChanges[3].pauseAt, now)
  assert.equal(wire.terminalLegacyChanges[2].editing, true)
  assert.equal(wire.terminalLegacyChanges[2].steer, true)
  assert.equal(wire.terminalLegacyChanges[2].edit.text, '回切前修订[Image #1]')
  assert.deepEqual(Buffer.from(wire.terminalLegacyChanges[2].edit.attachments[0].base64, 'base64'), files[1]!.bytes)
  assert.equal(wire.terminalChanges[0].editing, true)
  assert.deepEqual(wire.terminalQueueOrder, [{ session: successor,
    items: ['inherited-review', 'native-after-inherited', 'inherited-retry', 'inherited-pause'] }])
  assert.deepEqual(wire.terminalLegacyChanges[1].comments.map((item: { remark: string }) => item.remark),
    ['回切前修改的原批注', '接管后新增批注'])
  assert.equal(JSON.parse((await python([script, source.output, legacy])).stdout).terminalLegacyChanges, 4)
})

test('whole web rollback restores inherited legacy trigger deliveries with their original receipts', {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-legacy-trigger-rollback-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true, [], [], true)
  const original = { name: 'held-clock', ai: held.ai, session_id: held.id, label: '原规则', message: '原维护',
    event_template: '{reason}', observer: '', enabled: true, schedule: { kind: 'once', at: 1_900_000_000 },
    revision: 4, next_time: null, owner: 'queued', history_sessions: [] }
  Repository.sealHostedGoalProof(source.database, { node: 'synthetic-old-node', copyId: 'a'.repeat(32), bindings: [],
    triggers: [{ ...original, rollback_record: original }] })
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try {
    repo.saveSessionTrigger(held, original.name, { ...original, label: '调整规则' }, viewer)
    const { name, type, bytes } = files[0]!
    const attachment = 'legacy-trigger-reply-file'
    repo.db.prepare('INSERT INTO attachments VALUES (?,?,?,?)').run(attachment, name, type, bytes)
    repo.db.prepare('INSERT INTO attachment_owners VALUES (?,?)').run(attachment, keyOf(old))
    repo.db.prepare('UPDATE messages SET attachments=? WHERE id=?')
      .run(JSON.stringify([{ id: attachment, name, type, size: bytes.length }]), String(source.latest))
    const pending = repo.conversation(held, viewer).queue[0]!
    assert.equal(pending.deliveryEvidence?.checkpoint, 'undelivered')
    assert.equal(repo.wakeSessionTrigger(held, original.name, '重复事件', viewer).state, 'already_queued')
  } finally { repo.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('legacy-trigger-held')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  assert.partialDeepStrictEqual(sessions.find((session: { id: string }) => session.id === held.id).queue[0],
    { id: source.legacyHeldId, requestId: heldRequestId, legacyTrigger: { maintenance_agent: original.name } })
  const completed = sessions.find((session: { id: string }) => session.id === old.id).completed[0]
  assert.partialDeepStrictEqual(completed,
    { id: oldQueueId, requestId: oldRequestId, legacyTrigger: { session_trigger: 'done-clock', maintenance_agent: 'done-clock' } })
  assert.equal(completed.messages[1].attachments[0].name, files[0]!.name)
  const running = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try {
    const pending = running.conversation(held, viewer).queue[0]!
    running.reconcileDelivery(held, pending.id, 'restore-queue', pending.deliveryEvidence!.revision, '封存回执未送达', viewer)
    assert.equal(running.wakeSessionTrigger(held, original.name, '重复事件', viewer).state, 'already_queued')
  } finally { running.close() }
  const restored = await source.snapshot('legacy-trigger-restored')
  const restoredOutput = join(root.path, 'restored.json')
  await exportLegacyWebRollback(source.acl, source.batch, restored, source.selection, restoredOutput, true)
  assert.equal(await readFile(restoredOutput, 'utf8'), await readFile(source.output, 'utf8'))
  const { stdout } = await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
    restoredOutput, join(root.path, 'legacy-target')], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
  assert.equal(JSON.parse(stdout).triggerChanges, 1)
})

for (const mode of ['review', 'rule'] as const) test(`whole web rollback keeps cancelled native and inherited triggers out of the old outbox (${mode})`, {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-trigger-cancellations-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true, [], [], true)
  const config = { label: '待取消', message: '检查状态', event_template: '{reason}', observer: '', enabled: true,
    schedule: { kind: 'once', at: 1_900_000_000 } }
  const original = { ...config, name: 'held-clock', ai: held.ai, session_id: held.id,
    revision: 4, next_time: null, owner: 'queued', history_sessions: [] }
  Repository.sealHostedGoalProof(source.database, { node: 'synthetic-old-node', copyId: 'a'.repeat(32), bindings: [],
    triggers: [{ ...original, rollback_record: original }] })
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  let removedId: string
  try {
    const pending = repo.conversation(held, viewer).queue[0]!
    assert.equal(pending.deliveryEvidence?.checkpoint, 'undelivered')
    if (mode === 'review') {
      repo.reconcileDelivery(held, pending.id, 'discard', pending.deliveryEvidence!.revision, '确认未投递', viewer)
      // Reproduce an earlier workspace with only the existing review audit.
      assert.equal(repo.db.prepare('DELETE FROM session_trigger_cancellations WHERE item=?').run(pending.id).changes, 1)
    }
    repo.removeSessionTrigger(held, original.name, viewer)
    assert.equal(repo.conversation(held, viewer).queue.length, 0)
    repo.saveSessionTrigger(fresh, 'manual-stop', config, viewer)
    assert.equal(repo.wakeSessionTrigger(fresh, 'manual-stop', undefined, viewer).state, 'queued')
    removedId = repo.conversation(fresh, viewer).queue[0]!.id
    repo.removeQueued(fresh, removedId)
    repo.saveSessionTrigger(fresh, 'rule-stop', config, viewer)
    assert.equal(repo.wakeSessionTrigger(fresh, 'rule-stop', undefined, viewer).state, 'queued')
    repo.saveSessionTrigger(fresh, 'rule-stop', { ...config, enabled: false }, viewer)
    assert.equal(repo.conversation(fresh, viewer).queue.length, 0)
  } finally { repo.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('sealed-cancellations')
  const result = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(result.cancelledTriggers, 3)
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  const cancellations = sessions.flatMap((session: { cancelledTriggers?: { trigger?: string; id: string }[] }) =>
    session.cancelledTriggers ?? [])
  assert.deepEqual(cancellations.map((item: { trigger?: string }) => item.trigger ?? 'legacy').sort(),
    ['legacy', 'manual-stop', 'rule-stop'])
  assert.ok(cancellations.some((item: { id: string }) => item.id === removedId))
  const { stdout } = await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
    source.output, join(root.path, 'legacy-target')], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
  assert.equal(JSON.parse(stdout).cancelledTriggers, 3)

  const damaged = new DatabaseSync(source.database)
  try { damaged.prepare('DELETE FROM session_trigger_cancellations WHERE item=?').run(removedId) }
  finally { damaged.close() }
  const unproven = await source.snapshot('missing-cancellation')
  const rejected = join(root.path, 'rejected.json')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, unproven, source.selection, rejected, true),
    /无法还原的队列删除/)
  await assert.rejects(lstat(rejected), { code: 'ENOENT' })
})

test('whole web rollback round-trips changed trigger rules without resetting their clocks', {
  skip: !receiverRoot || !receiverPython,
}, async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-trigger-rollback-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  const base = { ai: old.ai, session_id: old.id, label: '原日历维护', message: '核对维护', event_template: '{reason}',
    observer: '', enabled: true, schedule: { kind: 'cron', expression: '0 9 * * mon-fri', timezone: 'Asia/Shanghai' },
    revision: 4, next_time: 1_900_000_000, owner: 'idle', history_sessions: [] }
  const edited = { ...base, name: 'a-edit' }
  const removed = { ...base, name: 'z-remove' }
  Repository.sealHostedGoalProof(source.database, { node: 'synthetic-old-node', copyId: 'a'.repeat(32), bindings: [],
    triggers: [edited, removed].map(rule => ({ ...rule, rollback_record: rule })) })
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try {
    repo.saveSessionTrigger(old, edited.name, { ...edited, label: '回切日历维护' }, viewer)
    repo.removeSessionTrigger(old, removed.name, viewer)
    repo.saveSessionTrigger(fresh, 'new-event', { ...base, label: '新事件', schedule: { kind: 'event' }, enabled: false }, viewer)
    for (const name of ['done-event', 'historic-event']) {
      repo.saveSessionTrigger(fresh, name, { ...base, schedule: { kind: 'event' } }, viewer)
      assert.equal(repo.wakeSessionTrigger(fresh, name, '  已完成维护\n', viewer).state, 'queued')
      const claim = repo.claim(Date.now(), [keyOf(old), keyOf(held), keyOf(unstarted)])
      assert.ok(claim)
      assert.equal(keyOf(claim.target), keyOf(fresh))
      repo.settle(fresh, claim.item.id, { text: '维护结束', model: 'codex-default', nativeId: 'fresh-native-thread' })
      if (name === 'historic-event') {
        repo.db.prepare("UPDATE receipts SET fingerprint='session-trigger' WHERE id=?").run(claim.item.id)
      }
    }
    repo.saveSessionTrigger(old, 'next-clock', { ...base, message: '  待发维护\n',
      schedule: { kind: 'once', at: 1_900_000_000 } }, viewer)
    assert.equal(repo.wakeSessionTrigger(old, 'next-clock', undefined, viewer).state, 'queued')
  } finally { repo.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('trigger-backup')
  const result = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(result.triggerChanges, 6)
  const { triggerChanges, sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  assert.partialDeepStrictEqual(triggerChanges.filter((rule: { name: string }) =>
    ['a-edit', 'new-event', 'next-clock', 'z-remove'].includes(rule.name)), [
    { name: 'a-edit', expected: edited, current: { ...edited, label: '回切日历维护', revision: 5 } },
    { name: 'new-event', expected: null, current: { session_id: fresh.id, enabled: false, next_time: null } },
    { name: 'next-clock', expected: null, current: { session_id: old.id, enabled: true, next_time: null } },
    { name: 'z-remove', expected: removed, current: null },
  ])
  const pending = sessions.find((session: { id: string }) => session.id === old.id).queue
    .find((item: { trigger?: string }) => item.trigger === 'next-clock')
  assert.match(pending.id, /^trigger-[0-9a-f]{64}$/)
  assert.equal(pending.text, '  待发维护\n')
  const completed = sessions.find((session: { id: string }) => session.id === fresh.id).completed
  assert.deepEqual(completed.slice(1).map((item: { trigger?: string | null }) => item.trigger), ['done-event', null])
  assert.equal(completed[1].messages[0].text, '  已完成维护\n')
  const { stdout } = await execute(receiverPython!, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
    source.output, join(root.path, 'legacy-target')], { windowsHide: true,
    env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
  assert.equal(JSON.parse(stdout).triggerChanges, 6)
  const running = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try { running.db.prepare("UPDATE queue SET state='uncertain' WHERE id=?").run(pending.id) }
  finally { running.close() }
  const unsettled = await source.snapshot('trigger-unsettled')
  const rejected = join(root.path, 'pending.json')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, unsettled, source.selection, rejected, true),
    /触发规则仍有待核对的投递/)
  await assert.rejects(lstat(rejected), { code: 'ENOENT' })
})

test('whole web rollback refuses private document changes without a sealed owner mapping', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-document-owner-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  const db = new DatabaseSync(source.database)
  try {
    new SessionDocuments(db).save(keyOf(held), viewer.id, { path: '/projects/report.txt', kind: 'file', name: 'report.txt' })
  } finally { db.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const stopped = await source.snapshot('document')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true),
    /私人文件引用回切缺少封存的旧账号映射/)
  await assert.rejects(lstat(source.output), { code: 'ENOENT' })
})

test('feedback category projection requires sealed inventory and retains archived keys', () => {
  const before = new DatabaseSync(':memory:')
  const after = new DatabaseSync(':memory:')
  try {
    FeedbackCatalog.initialize(before)
    FeedbackCatalog.initialize(after)
    const original = new FeedbackCatalog(before).list()
    const catalog = new FeedbackCatalog(after)
    const added = catalog.save(undefined, { label: '新类别' })
    const archived = catalog.save('verbose', { archived: true })
    assert.throws(() => projectLegacyFeedbackCategories(before, after, undefined), /反馈类别封存目录/)
    const changes = projectLegacyFeedbackCategories(before, after, original.length)
    assert.equal(changes.length, 2)
    assert.deepEqual(changes.find(change => change.key === added.key)?.expected, null)
    assert.equal(changes.find(change => change.key === archived.key)?.current.archived, true)
    after.prepare('DELETE FROM feedback_categories WHERE key=?').run('verbose')
    assert.throws(() => projectLegacyFeedbackCategories(before, after, original.length), /须通过停用回切/)
  } finally {
    before.close()
    after.close()
  }
})

test('whole web rollback restores legacy and new message IDs in favorite snapshots', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-favorites-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  const db = new DatabaseSync(source.database)
  try {
    const existing = db.prepare('SELECT message FROM legacy_message_ids WHERE session=? AND legacy_id=?')
      .get(keyOf(old), 'original-prompt')!.message
    const added = db.prepare("SELECT id FROM messages WHERE session=? AND role='assistant'").get(keyOf(fresh))!.id
    db.prepare('INSERT INTO session_favorites VALUES (?,?)').run(existing, now + 100)
    db.prepare('INSERT INTO session_favorites VALUES (?,?)').run(added, now + 200)
  } finally { db.close() }
  const stopped = await source.snapshot('favorite-snapshot')
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const result = await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(result.favoriteChanges, 2)
  const { favoriteChanges } = JSON.parse(await readFile(source.output, 'utf8'))
  const previous = favoriteChanges.find((change: SessionRef) => change.id === old.id)
  assert.equal(previous.message, 'original-prompt')
  assert.equal(previous.snapshot.prompt_mid, 'original-prompt')
  assert.equal(previous.snapshot.answer_mid, 'original-reply')
  assert.equal(previous.current, now + 100)
  const added = favoriteChanges.find((change: SessionRef) => change.id === fresh.id)
  assert.equal(added.imported, true)
  assert.equal(added.snapshot.prompt, '新会话问题')
})

test('whole web rollback includes delivered feedback and preserves held queue comment identifiers', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-comments-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true, [
    { id: 'q-123456789abc', remark: '待编辑', tag: '', createdAt: now - 1 },
    { id: 'q-123456789abd', remark: '待删除', tag: '', createdAt: now },
  ])
  const open = () => new Repository(source.database, false, false, true, true, host, 'native-takeover')
  const repo = open()
  const message = repo.conversation(fresh, viewer).messages.find(row => row.role === 'assistant')!.id
  try {
    repo.saveComment(fresh, message, { remark: '已有答复评论', tag: '回切' }, undefined, viewer)
  } finally { repo.close() }
  const stopped = await source.snapshot('stopped-history-comment')
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  assert.equal((await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)).commentChanges, 1)
  const { commentChanges } = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(commentChanges.map((entry: { message: string; imported: boolean; current: { author: string } }) =>
    [entry.message, entry.imported, entry.current.author]), [[message, true, viewer.name]])
  const queued = open()
  try {
    queued.saveComment(old, 'pending-new-01', { remark: '还在排队的评论', tag: '' }, undefined, viewer)
    const imported = queued.listComments(held, source.heldItem, 0, viewer).items
    const edited = imported.find(comment => comment.remark === '待编辑')!
    const removed = imported.find(comment => comment.remark === '待删除')!
    queued.saveComment(held, source.heldItem, { remark: '修改原评论', tag: '原编号' }, edited.id, viewer)
    queued.saveComment(held, source.heldItem, { remark: '', tag: '' }, removed.id, viewer)
  } finally { queued.close() }
  const changed = await source.snapshot('stopped-queue-comment')
  const output = join(root.path, 'queue-comment.json')
  assert.equal((await exportLegacyWebRollback(source.acl, source.batch, changed, source.selection, output, true)).queueCommentChanges, 3)
  const { queueCommentChanges } = JSON.parse(await readFile(output, 'utf8'))
  const created = queueCommentChanges.find((row: { item: string }) => row.item === 'pending-new-01')
  assert.equal(created.existingItem, false)
  assert.equal(created.current.author, viewer.name)
  assert.match(created.commentId, /^q-[a-f0-9]{32}$/)
  const edited = queueCommentChanges.find((row: { commentId: string }) => row.commentId === 'q-123456789abc')
  assert.deepEqual([edited.item, edited.existingItem, edited.expected.remark, edited.current.remark],
    [heldQueueId, true, '待编辑', '修改原评论'])
  const removed = queueCommentChanges.find((row: { commentId: string }) => row.commentId === 'q-123456789abd')
  assert.deepEqual([removed.item, removed.expected.remark, removed.current], [heldQueueId, '待删除', null])
})

test('whole web rollback binds old queue notes only to their proven completed turn', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-promoted-comments-'))
  const kept = { id: 'q-123456789abe', remark: '随旧排队消息送达', tag: '演练', createdAt: now - 1 }
  const removed = { id: 'q-123456789abf', remark: '送达后删掉', tag: '', createdAt: now - 1 }
  const source = await fixture(root.path, false, false, true, false, false, null, true, [], [kept, removed])
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  try {
    const current = repo.listComments(old, source.importedItem, 0, viewer).items
    assert.equal(current.length, 2)
    repo.removeComment(old, source.importedItem, current.find(row => row.remark === removed.remark)!.id, viewer)
  } finally { repo.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const backup = await source.snapshot('promoted')
  const report = await exportLegacyWebRollback(source.acl, source.batch, backup, source.selection, source.output, true)
  assert.equal(report.queueCommentChanges, 2)
  assert.equal(report.commentChanges, 1)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  const comment = wire.commentChanges[0]
  assert.deepEqual([comment.message, comment.current.remark, comment.imported], [source.importedItem, kept.remark, true])
  assert.deepEqual(wire.queueCommentChanges.find((row: { commentId: string }) => row.commentId === kept.id).delivered,
    { message: source.importedItem, commentId: comment.commentId })
  assert.deepEqual(wire.queueCommentChanges.find((row: { commentId: string }) => row.commentId === removed.id).delivered,
    { message: source.importedItem })
  if (receiverRoot && receiverPython) {
    const { stdout } = await execute(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      source.output, join(root.path, 'legacy-target')], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    assert.equal(JSON.parse(stdout).queueCommentChanges, 2)
  }
  const db = new DatabaseSync(source.database)
  try {
    db.prepare("UPDATE session_comments SET message=? WHERE session=? AND remark=?")
      .run(String(source.latest), keyOf(old), kept.remark)
  } finally { db.close() }
  const conflict = await source.snapshot('wrong-prompt')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, conflict, source.selection,
    join(root.path, 'wrong-prompt.json'), true), /已送达消息归属冲突/)
})

test('planned branches roll back pending and completed work without replaying the original submissions', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-planned-'))
  const source = await fixture(root.path, false, false, true, false, false, null, true)
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  const emptyOrigin = { ai: 'codex', id: 'planned-empty-origin' } as const
  let pendingBranch: SessionRef, completedBranch: SessionRef
  let intermediate: SessionRef, nextIntermediate: SessionRef, finalBranch: SessionRef
  try {
    repo.setQueuePaused(fresh, true, viewer)
    const pendingInputs = ['planned-new-011', 'planned-new-012']
    for (const id of pendingInputs) {
      repo.submit(id, { session: fresh }, id, [{ name: 'note.txt', type: 'text/plain', bytes: Buffer.from(id) }], viewer)
    }
    const pendingPlan = repo.captureQueuePlan(fresh, viewer)
    pendingBranch = repo.applyQueueBatch(fresh, pendingPlan.rows, [],
      [{ ids: pendingInputs, task: '派生后待发' }], viewer).branches[0]!.session
    const heldInput = repo.conversation(held, viewer).queue[0]!
    repo.reconcileDelivery(held, heldInput.id, 'restore-queue', heldInput.deliveryEvidence!.revision, 'Fixture evidence', viewer)
    const companion = 'planned-new-013'
    repo.submit(companion, { session: held }, companion, [], viewer)
    const completedPlan = repo.captureQueuePlan(held, viewer)
    completedBranch = repo.applyQueueBatch(held, completedPlan.rows, [],
      [{ ids: [heldInput.id, companion], task: '派生后完成' }], viewer).branches[0]!.session
    repo.setQueuePaused(completedBranch, false, viewer)
    assert.equal(repo.claim()?.item.id, heldInput.id)
    repo.settle(completedBranch, heldInput.id, { text: '派生任务答复', model: 'fixture', nativeId: 'planned-fixture' })
    repo.submit('planned-new-014', { draft: { ...emptyOrigin, folder: folder.id, parent: null } }, '全部分出去（一）', [], viewer)
    repo.setQueuePaused(emptyOrigin, true, viewer)
    repo.submit('planned-new-015', { session: emptyOrigin }, '全部分出去（二）',
      [{ name: 'note.txt', type: 'text/plain', bytes: Buffer.from('nested evidence') }], viewer)
    const emptyPlan = repo.captureQueuePlan(emptyOrigin, viewer)
    intermediate = repo.applyQueueBatch(emptyOrigin, emptyPlan.rows, [],
      [{ ids: ['planned-new-014', 'planned-new-015'], task: '从新建会话派生' }], viewer).branches[0]!.session
    repo.submit('planned-new-016', { session: intermediate }, '再合并一条', [], viewer)
    const middlePlan = repo.captureQueuePlan(intermediate, viewer)
    nextIntermediate = repo.applyQueueBatch(intermediate, middlePlan.rows, [],
      [{ ids: ['planned-new-014', 'planned-new-016'], task: '上一条任务成为下一层主项' }], viewer).branches[0]!.session
    repo.submit('planned-new-017', { session: nextIntermediate }, '改用新提交作为主项',
      [{ name: 'note.txt', type: 'text/plain', bytes: Buffer.from('last evidence') }], viewer)
    const lastPlan = repo.captureQueuePlan(nextIntermediate, viewer)
    finalBranch = repo.applyQueueBatch(nextIntermediate, lastPlan.rows, [],
      [{ ids: ['planned-new-017', 'planned-new-014'], task: '上一条任务成为末层伴随项' }], viewer).branches[0]!.session
  } finally { repo.close() }
  await writeFile(source.selection, JSON.stringify({ allWebChanges: true }))
  const backup = await source.snapshot('planned')
  const report = await exportLegacyWebRollback(source.acl, source.batch, backup, source.selection, source.output, true)
  assert.equal(report.retired, 10)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  const session = (ref: SessionRef) => wire.sessions.find((entry: SessionRef) => keyOf(entry) === keyOf(ref))
  const pending = session(pendingBranch).queue[0]
  const completed = session(completedBranch).completed[0]
  assert.equal(pending.attachments.length, 2)
  assert.deepEqual(session(fresh).retired.map((item: { id: string }) => item.id), ['planned-new-011', 'planned-new-012'])
  assert.ok(session(fresh).retired.every((item: { branch: { item: string } }) => item.branch.item === pending.id))
  assert.equal(session(held).retired[0].id, heldQueueId)
  assert.equal(session(held).retired[0].existing, true)
  assert.equal(session(held).retired[0].branch.item, completed.id)
  assert.equal(completed.messages[0].text, '派生后完成')
  assert.deepEqual(session(emptyOrigin).queue, [])
  assert.deepEqual(session(emptyOrigin).completed, [])
  assert.equal(session(emptyOrigin).retired.length, 2)
  const [firstTransfer] = session(intermediate).retired
  const [, secondTransfer] = session(nextIntermediate).retired
  const [last] = session(finalBranch).queue
  assert.equal(session(emptyOrigin).retired[0].branch.item, firstTransfer.id)
  assert.equal(firstTransfer.branch.item, secondTransfer.id)
  assert.equal(secondTransfer.branch.item, last.id)
  assert.deepEqual(last.attachments.map((file: { base64: string }) => Buffer.from(file.base64, 'base64').toString()),
    ['last evidence', 'nested evidence'])
  assert.deepEqual(session(intermediate).queue, [])
  assert.deepEqual(session(nextIntermediate).queue, [])
  if (receiverRoot && receiverPython) {
    const { stdout } = await execute(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      source.output, join(root.path, 'legacy-target')], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    assert.equal(JSON.parse(stdout).retired, 10)
  }
})

test('export fails without publishing when a selected session or input lacks proof', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-'))
  const source = await fixture(root.path)
  await source.select([old])
  const clean = await source.snapshot('clean')
  const exportFrom = (backup: string) =>
    exportLegacyWebRollback(source.acl, source.batch, backup, source.selection, source.output, true)
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, clean, source.selection, source.output, false), /停止写入/)
  await source.select([unstarted])
  await assert.rejects(exportFrom(clean), /没有可恢复的原生历史/)
  await source.select([old])
  const manifest = join(source.batch, 'legacy-history.json')
  const originalManifest = await readFile(manifest, 'utf8')
  await writeFile(manifest, originalManifest.replace('"records": 5', '"records": 2'))
  await assert.rejects(exportFrom(clean), /ACL 基线匹配/)
  await writeFile(manifest, originalManifest)
  const key = keyOf(old)
  const mutations = [
    { sql: "DELETE FROM workspace_migrations WHERE id LIKE 'legacy-hosted-source:%'", error: /ACL 基线锚点/ },
    { sql: "UPDATE messages SET text='changed' WHERE session=? AND seq=1", values: [key], error: /历史前缀变更/ },
    { sql: "UPDATE queue SET state='uncertain' WHERE id='pending-new-01'", error: /未决投递/ },
    { sql: "INSERT INTO native_attempts VALUES ('pending-new-01',0,'{}')", error: /未决投递/ },
    { sql: `UPDATE queue SET attachments='[{"id":"fixture-file"}]' WHERE id='pending-new-01'`, error: /附件描述/ },
    { sql: "INSERT INTO queue_controls(item,kind) VALUES ('pending-new-01','pause')", error: /队列控制项含消息正文/ },
    { sql: "INSERT INTO submission_schedules VALUES ('pending-new-01',2000000000000)", error: /提交指纹不符/ },
    { sql: "DELETE FROM queue WHERE id='pending-new-01'", error: /队列删除/ },
    { sql: "UPDATE sessions SET name='changed' WHERE key=?", values: [key], error: /改名/ },
  ]
  const snapshotFile = join(clean, 'workspace.sqlite')
  const bytes = await readFile(snapshotFile)
  for (const [index, mutation] of mutations.entries()) {
    await writeFile(source.database, bytes)
    const database = new DatabaseSync(source.database)
    try { database.prepare(mutation.sql).run(...(mutation.values ?? [])) }
    finally { database.close() }
    await assert.rejects(exportFrom(await source.snapshot('invalid-' + index)), mutation.error)
    await assert.rejects(lstat(source.output), { code: 'ENOENT' })
  }
})

test('exports attachment-only submissions, completed history and held old files in original order', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-files-'))
  const source = await fixture(root.path, true)
  const stopped = await source.snapshot('backup')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  const original = await readFile(source.output, 'utf8')
  const { sessions: [created, waiting, existing] } = JSON.parse(original)
  const [freshPrompt, freshReply] = created.completed[0].messages
  const oldPrompt = existing.completed[0].messages[0]
  const [textOnly, newPending] = existing.queue
  assert.equal(freshPrompt.text, '')
  assert.equal(newPending.text, '')
  assert.equal(textOnly.id, 'pending-new-02')
  assert.equal(textOnly.attachments, undefined)
  assert.equal(freshReply.text, '')
  assert.equal(existing.completed[0].messages[1].attachments, undefined)
  assert.equal(waiting.queue[0].id, heldQueueId)
  const db = new DatabaseSync(source.database, { readOnly: true })
  try {
    for (const [owner, table, id] of [
      [freshPrompt, 'messages', 'fresh-turn-01'], [oldPrompt, 'messages', source.importedItem],
      [waiting.queue[0], 'queue', source.heldItem], [newPending, 'queue', 'pending-new-01'],
    ]) {
      const refs = JSON.parse(String(db.prepare(`SELECT attachments FROM ${table} WHERE id=?`).get(id)?.attachments))
      assert.deepEqual(owner.attachments, files.map((file, i) => ({
        id: refs[i].id, name: file.name, type: file.type, size: file.bytes.length,
        sha256: createHash('sha256').update(file.bytes).digest('hex'), base64: file.bytes.toString('base64'),
      })))
      assert.equal(owner.attachments[0].base64, 'QQ==')
    }
  } finally { db.close() }
  assert.deepEqual(freshReply.attachments, [{
    ...freshPrompt.attachments[0], id: 'reply-file-fixture',
  }])
  await source.select([fresh, old, held])
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  assert.equal(await readFile(source.output, 'utf8'), original)
})

test('rejects altered attachment content, order, ownership and unsafe descriptors before publishing', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-file-proof-'))
  const source = await fixture(root.path, true)
  const clean = await source.snapshot('clean')
  const bytes = await readFile(join(clean, 'workspace.sqlite'))
  const newItem = 'pending-new-01'
  const firstNewFile = "(SELECT json_extract(attachments,'$[0].id') FROM queue WHERE id='pending-new-01')"
  const firstOldFile = "(SELECT json_extract(attachments,'$[0].id') FROM messages WHERE id=?)"
  const reorder = "UPDATE queue SET attachments=json_array(json_extract(attachments,'$[1]'),json_extract(attachments,'$[0]')) WHERE id=?"
  const updateRef = 'UPDATE queue SET attachments=json_set(attachments,?,?) WHERE id=?'
  const mutations = [
    { sql: `UPDATE attachments SET bytes=X'42' WHERE id=${firstNewFile}`, error: /提交指纹/ },
    { sql: `UPDATE attachments SET bytes=X'4243' WHERE id=${firstNewFile}`, error: /内容描述不符/ },
    { sql: `UPDATE attachments SET name='edited.txt' WHERE id=${firstNewFile}`, error: /内容描述不符/ },
    { setup: `UPDATE attachments SET name='edited.txt' WHERE id=${firstNewFile}`,
      sql: updateRef, values: ['$[0].name', 'edited.txt', newItem], error: /提交指纹/ },
    { sql: `UPDATE attachment_owners SET session=? WHERE attachment=${firstNewFile}`, values: [keyOf(fresh)], error: /归属/ },
    { sql: reorder, values: [newItem], error: /提交指纹/ },
    { sql: reorder, values: [source.heldItem], error: /旧队列的原始附件已变化/ },
    { sql: "UPDATE queue SET attachments='[]' WHERE id=?", values: [source.heldItem], error: /旧队列的原始附件已变化/ },
    { sql: `UPDATE attachments SET bytes=X'42' WHERE id=${firstOldFile}`, values: [source.importedItem], error: /旧队列的原始附件已变化/ },
    { sql: updateRef, values: ['$[0].name', '../outside.txt', newItem], error: /附件名称不安全/ },
    { sql: updateRef, values: ['$[0].name', '..', newItem], error: /附件名称不安全/ },
    { sql: updateRef, values: ['$[0].type', 'text/plain\r\nInjected', newItem], error: /附件类型无效/ },
    { sql: updateRef, values: ['$[0].size', 24 * 1024 * 1024 + 1, newItem], error: /附件长度/ },
    { sql: 'UPDATE queue SET attachments=? WHERE id=?',
      values: [JSON.stringify(Array(21).fill(null)), newItem], error: /附件列表无效或超限/ },
    { sql: 'UPDATE queue SET attachments=? WHERE id=?',
      values: [JSON.stringify(Array.from({ length: 5 }, (_, index) => ({
        id: 'large-' + index, name: 'large.bin', type: 'application/octet-stream', size: 24 * 1024 * 1024,
      }))), newItem], error: /回切包超过 128 MiB/ },
  ]
  for (const [index, mutation] of mutations.entries()) {
    await writeFile(source.database, bytes)
    const db = new DatabaseSync(source.database)
    try {
      if (mutation.setup) db.exec(mutation.setup)
      db.prepare(mutation.sql).run(...(mutation.values ?? []))
    }
    finally { db.close() }
    const stopped = await source.snapshot('invalid-' + index)
    await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true),
      mutation.error, mutation.sql)
    await assert.rejects(lstat(source.output), { code: 'ENOENT' })
  }
})

test('attests the original MIME while exporting the verified delivery MIME', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-file-mime-'))
  const source = await fixture(root.path, true, true)
  const stopped = await source.snapshot('backup')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  const wire = JSON.parse(await readFile(source.output, 'utf8'))
  const freshTurn = wire.sessions.find((entry: { id: string }) => entry.id === fresh.id).completed[0]
  assert.equal(freshTurn.messages[0].attachments[0].type, 'image/gif')
  assert.equal(freshTurn.messages[0].attachments[0].sourceType, undefined)

  const db = new DatabaseSync(source.database)
  try { db.exec('DROP TABLE attachment_source_types') } finally { db.close() }
  const oldBackup = await source.snapshot('before-original-mime')
  const rejected = join(root.path, 'rejected.json')
  await assert.rejects(exportLegacyWebRollback(source.acl, source.batch, oldBackup, source.selection, rejected, true),
    /提交指纹不符.*fresh-turn-01/)
  await assert.rejects(lstat(rejected), { code: 'ENOENT' })
})

test('exports settings-only sessions and authenticates the sealed runtime baseline', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-runtime-'))
  const source = await fixture(root.path, false, false, true)
  await writeFile(source.selection, JSON.stringify([unstarted, old]))
  const stopped = await source.snapshot('backup')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  assert.deepEqual(sessions.find((entry: { id: string }) => entry.id === unstarted.id).runtime,
    { expected: {}, changes: { model: 'selected-model' } })
  assert.deepEqual(sessions.find((entry: { id: string }) => entry.id === old.id).runtime, { expected: previousRuntime,
    changes: { model: null, effort: 'high', cwd: root.path, permission_mode: 'workspace-write' } })
})

test('requires a supplier mapping consistent with the old provider before publishing', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-provider-'))
  const source = await fixture(root.path, false, false, true, true)
  const stopped = await source.snapshot('backup')
  const args = [source.acl, source.batch, stopped, source.selection, source.output] as const
  await assert.rejects(exportLegacyWebRollback(...args, true), /供应变化缺少旧版反向映射/)
  const wrong = join(root.path, 'wrong-suppliers.json')
  await writeFile(wrong, JSON.stringify({ codex: { 'old-service': 'default', 'different-service': 'backup' } }))
  await assert.rejects(exportLegacyWebRollback(...args, true, wrong), /供应映射与原迁移候选封存不符/)
  await assert.rejects(lstat(source.output), { code: 'ENOENT' })
  await execute(process.execPath, [cli, 'export-legacy-web-rollback', ...args, '--source-stopped',
    '--supplier-mapping', source.mapping!], { windowsHide: true })
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  assert.equal(sessions.find((entry: { id: string }) => entry.id === old.id).runtime.changes.resource, 'selected-service')
})

test('rolls back ordered pending controls and acknowledges already applied controls without running them again', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-web-rollback-controls-'))
  const source = await fixture(root.path, false, false, false, false, true)
  const stopped = await source.snapshot('backup')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true)
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  const [currentFresh, currentHeld, currentOld] = sessions
  assert.deepEqual(currentOld.queue.map((entry: { id: string }) => entry.id),
    ['pending-pause-01', 'pending-new-02', 'pending-model-01', 'pending-new-01'])
  assert.equal(currentOld.queue[0].control.options.resume_at, 0)
  assert.ok(currentOld.queue[0].control.submittedOptions.resume_at > Date.now() / 1000)
  assert.deepEqual(currentOld.queue[2].control, { kind: 'model', options: { model: '', effort: 'high' } })
  assert.equal(currentHeld.queue[0].id, oldControls[1].id)
  assert.deepEqual(currentHeld.queue[0].control, { kind: 'pause', options: { resume_at: 1_950_000_000 },
    expectedOptions: oldControls[1].control })
  assert.equal(currentHeld.settledControls[0].id, oldControls[0].id)
  assert.deepEqual(currentFresh.runtime.changes, { model: 'cutover-new-model' })
  assert.deepEqual(currentFresh.queuePause, { expected: false, paused: true })
  assert.deepEqual(currentFresh.settledControls.map((entry: { id: string }) => entry.id).sort(),
    ['removed-model-01', 'settled-model-01', 'settled-pause-01'])
  assert.equal(currentFresh.settledControls.find((entry: { id: string }) => entry.id === 'removed-model-01').removed, true)
  if (receiverRoot && receiverPython) {
    const { stdout } = await execute(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      source.output, join(root.path, 'legacy-target')], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    assert.deepEqual(JSON.parse(stdout), { sessions: 3, completed: 2, queued: 6, alreadyApplied: false })
  }
})

test('captures, retries, edits, applies and rolls back all five current runtime settings', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'lingnet-runtime-control-'))
  const source = await fixture(root.path, false, false, true, true)
  const repo = new Repository(source.database, false, false, true, true, host, 'native-takeover')
  const request = { kind: 'current-model' } as const
  const apply = 'runtime-control-applied'
  const pending = 'runtime-control-pending'
  const place = { anchor: 'pending-new-02', side: 'before' } as const
  const selectedCwd = join(root.path, 'next-workdir')
  await mkdir(selectedCwd)
  const withDirectory = { ...request, cwd: selectedCwd }
  const snapshot = { captured: true, supplier: 'backup', cwd: selectedCwd, permissionMode: 'workspace-write' }
  const capabilities = { models: ['next-model', 'backup-model'], defaultModel: 'backup-model', efforts: ['high'] }
  try {
    repo.setQueuePaused(old, true, viewer)
    repo.addQueueControl(old, pending, withDirectory, place, viewer, (resolved, supplier) => {
      assert.deepEqual(resolved, { kind: 'model', model: null, effort: 'high', runtime: snapshot })
      assert.equal(supplier, 'backup')
    }, value => value === selectedCwd ? selectedCwd : undefined)
    const edit = repo.beginQueueEdit(old, pending, viewer)
    repo.saveQueueControl(old, pending, edit.token, { kind: 'model', model: 'next-model', effort: null },
      viewer, undefined, null)
    assert.deepEqual(repo.addQueueControl(old, pending, withDirectory, place, viewer, () => assert.fail('resolved again'),
      () => assert.fail('resolved directory again')), { id: pending })
    assert.throws(() => repo.addQueueControl(old, pending, withDirectory, { ...place, side: 'after' }, viewer), /编号/)
    assert.throws(() => repo.addQueueControl(old, pending, request, place, viewer), /编号/)
    assert.throws(() => repo.addQueueControl(old, pending, { ...request, cwd: root.path }, place, viewer), /编号/)
    assert.throws(() => repo.addQueueControl(old, pending, { kind: 'model', model: null, effort: 'high' }, place, viewer), /编号/)
    assert.equal(repo.conversation(old, viewer).session.supplier, 'backup')

    repo.addQueueControl(fresh, apply, request, undefined, viewer)
    repo.setSessionOptions(fresh, { supplier: 'backup', model: 'backup-model', effort: 'high' }, viewer, capabilities)
    repo.db.prepare('UPDATE session_locations SET cwd=? WHERE session=?').run(join(root.path, 'different-workdir'), keyOf(fresh))
    repo.db.prepare('INSERT INTO legacy_session_permissions VALUES (?,?)').run(keyOf(fresh), 'read-only')
    assert.deepEqual(repo.applyNextQueueControl(Date.now(), () => capabilities, (target, runtime) => {
      assert.deepEqual(target, fresh)
      assert.deepEqual(runtime, { supplier: null, cwd: root.path, permissionMode: null })
      return runtime
    }), fresh)
    const applied = repo.conversation(fresh, viewer)
    assert.equal(applied.session.supplier, undefined)
    assert.equal(applied.session.model, 'next-model')
    assert.equal(applied.session.effort, undefined)
    assert.equal(applied.session.cwd, root.path)
    assert.equal(applied.session.legacyPermissionMode, undefined)
    assert.equal(applied.queue.length, 0)
    assert.deepEqual(repo.addQueueControl(fresh, apply, request, undefined, viewer, () => assert.fail('resolved again')), { id: apply })
    assert.equal(repo.conversation(fresh, viewer).queue.length, 0)

    repo.addQueueControl(fresh, 'runtime-control-unavailable', request, undefined, viewer)
    assert.deepEqual(repo.applyNextQueueControl(Date.now(), () => capabilities, () => { throw new Error('目录不可用') }), fresh)
    assert.equal(repo.conversation(fresh, viewer).queue[0]?.state, 'failed')
    repo.removeQueued(fresh, 'runtime-control-unavailable')
  } finally { repo.close() }

  const stopped = await source.snapshot('backup')
  await exportLegacyWebRollback(source.acl, source.batch, stopped, source.selection, source.output, true, source.mapping)
  const { sessions } = JSON.parse(await readFile(source.output, 'utf8'))
  const currentOld = sessions.find((entry: SessionRef) => entry.id === old.id)
  assert.equal(currentOld.queue[0].id, pending)
  assert.deepEqual(currentOld.queue[0].control, { kind: 'model',
    options: { model: 'next-model', effort: '', resource: 'old-service', cwd: selectedCwd, permission_mode: 'workspace-write' },
    submittedOptions: { model: '', effort: 'high', resource: 'selected-service', cwd: selectedCwd, permission_mode: 'workspace-write' } })
  const currentFresh = sessions.find((entry: SessionRef) => entry.id === fresh.id)
  assert.deepEqual(currentFresh.settledControls.find((item: { id: string }) => item.id === apply).control, {
    kind: 'model', options: { model: 'next-model', effort: '', resource: 'old-service', cwd: root.path, permission_mode: '' },
  })
  if (receiverRoot && receiverPython) {
    const { stdout } = await execute(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      source.output, join(root.path, 'legacy-target')], { windowsHide: true,
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' } })
    assert.deepEqual(JSON.parse(stdout), { sessions: 3, completed: 2, queued: 4, alreadyApplied: false })
  }
})
