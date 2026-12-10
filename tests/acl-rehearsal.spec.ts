import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as upstreamRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Repository } from '../server/repository.ts'
import type { HostIssuer } from '../server/acl-binding.ts'
import { stageLegacyHostedTakeover, verifyLegacyHostedTakeover } from '../server/legacy-acl.ts'
import { workspaceFileDigest } from '../server/storage-snapshot.ts'
import { listening } from './peer-fixture.ts'
import { openSidebarMenu } from './context-menu.ts'

const mount = '/cluster/lingnet-preview'
const known = { ai: 'codex', id: 'shared-review' } as const
const held = { ai: 'codex', id: 'held-review' } as const
const accepted = { ai: 'codex', id: 'accepted-review' } as const
const acceptedText = '旧版已经收到的任务'
const acceptedFile = { name: 'accepted-proof.txt', type: 'text/plain', bytes: Buffer.from('原始附件快照') }
const acceptedAttachmentNote = `${acceptedText}\n\n附件（已保存在本机）：\n- C:/uploads/accepted-proof.txt（${acceptedFile.name}，${acceptedFile.bytes.length} 字节）`
const acceptedImage = { name: '原始图片.png', type: 'image/png',
  bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64') }
const acceptedImagePath = 'C:/uploads/accepted-original.png'
const restorable = { ai: 'codex', id: 'queue-recovery-review' } as const
const controls = { ai: 'codex', id: 'control-recovery-review' } as const
const locked = { ai: 'codex', id: 'archive-review' } as const
const defaultArchive = { ai: 'codex', id: 'legacy-default-review' } as const
const continuations = [
  { ai: 'codex', id: 'continue-codex', legacyPermissionMode: 'workspace-write', reply: '模型更换后完成' },
  { ai: 'claude-code', id: 'continue-claude', legacyPermissionMode: 'bypassPermissions', reply: 'Claude 运行权限已验证' },
  { ai: 'dsh', id: 'continue-dsh', legacyPermissionMode: 'danger-full-access', reply: 'DSH 回复' },
] as const

for (const expectedIssuer of ['codeyun', 'codehub'] as const) test(`${expectedIssuer} isolated ACL, native takeover and rollback`, async ({ page, context, isMobile }) => {
  test.setTimeout(75_000)
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-acl-browser-'))
  const root = scratch.path
  const sourceDir = join(root, 'source')
  const file = join(sourceDir, 'preview.sqlite')
  const writeDir = join(root, 'write')
  const nativeDir = join(root, 'native')
  const folderRepair = join(root, 'folder-defaults.json')
  const cwd = join(root, 'project')
  const otherCwd = join(root, 'second-project')
  const turnsLog = join(root, 'turns.jsonl')
  const scheduled = Date.now() - 60_000
  mkdirSync(sourceDir)
  mkdirSync(writeDir)
  mkdirSync(cwd)
  mkdirSync(otherCwd)
  let issuer: HostIssuer = expectedIssuer
  let runtime: string | undefined
  const host = createServer((request, response) => {
    if (request.url === '/identity') {
      const id = request.headers.authorization?.match(/^Bearer (manager|editor|reader|outside|admin)$/)?.[1]
      if (!id) { response.writeHead(401).end(); return }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id, name: id, superuser: id === 'admin', issuer,
      }))
      return
    }
    if (runtime && request.url?.startsWith(mount + '/')) {
      const url = new URL(request.url, runtime)
      const upstream = upstreamRequest(url, { method: request.method, headers: { ...request.headers, host: url.host } }, result => {
        response.writeHead(result.statusCode!, result.headers)
        result.pipe(response)
      })
      upstream.on('error', () => { if (!response.headersSent) response.writeHead(503); response.end() })
      response.on('close', () => upstream.destroy())
      request.pipe(upstream)
    } else response.writeHead(404).end()
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('Missing isolated host address')
  const origin = `http://127.0.0.1:${address.port}`
  const binding = { issuer, origin, verifier: origin + '/identity' }
  let child: ReturnType<typeof spawn> | undefined
  let exited: Promise<unknown> | undefined
  let rehearsalChild: ReturnType<typeof spawn> | undefined
  let rehearsalExited: Promise<unknown> | undefined
  let nativeChild: ReturnType<typeof spawn> | undefined
  let nativeExited: Promise<unknown> | undefined
  try {
    const staged = new Repository(file)
    const evidence = 'a'.repeat(64)
    const defaults = { format: 'lingnet-legacy-folder-defaults-repair-v1', batchEvidence: evidence, node: 'legacy-node',
      folders: [{ id: 'shared', harness: 'codex', displayLimit: 20 }] }
    writeFileSync(folderRepair, JSON.stringify({ ...defaults,
      sha256: createHash('sha256').update(JSON.stringify(defaults)).digest('hex') }))
    try {
      const batch = staged.beginLegacyBatch()
      const common = { parent: null, status: 'idle', updatedAt: 1795581000000, memoCount: 0, queueCount: 0 } as const
      batch.add({ session: { ...known, ...common, archived: false, name: '共享历史', folder: 'shared',
        cwd, legacyPermissionMode: 'danger-full-access' },
        receipts: [{ source: 'outbox', id: 'source-completed', requestId: 'source-run-request', delivered: true }],
        messages: [{ message: { id: 'old', role: 'user', text: '仅映射账号可见的正文', createdAt: common.updatedAt },
          files: [{ name: 'proof.txt', type: 'text/plain', bytes: Buffer.from('protected attachment') }] }] })
      batch.add({ session: { ...held, ...common, archived: false, name: '旧队列待核', folder: 'shared', cwd },
        receipts: [{ source: 'outbox', id: 'old-held-message', requestId: null, delivered: false }], messages: [],
        outbox: {
          state: { manualPaused: true, turnStatus: null, failedTurn: false, settings: {}, autoplan: false, hasDeliveryMetadata: true },
          rows: [{ metadata: { id: 'old-held-message', state: 'pending', kind: 'message', channel: 'chat', steer: false, editing: false },
            text: '旧版暂停的请求', createdAt: common.updatedAt, files: [], comments: [] }],
        } })
      batch.add({ session: { ...accepted, ...common, archived: false, name: '旧版在途', folder: 'shared', cwd },
        receipts: [{ source: 'outbox', id: 'source-accepted', requestId: 'source-accepted-request', delivered: true }],
        messages: [{ message: { id: 'accepted-user', role: 'user', text: acceptedText, createdAt: scheduled },
          files: [{ ...acceptedImage, name: 'image-7.png' }] }],
        outbox: {
          state: { manualPaused: true, turnStatus: 'failed', failedTurn: true, settings: {}, autoplan: false, hasDeliveryMetadata: true },
          rows: [{ metadata: { id: 'source-accepted', requestId: 'source-accepted-request', state: 'uncertain',
            kind: 'message', channel: 'chat', steer: false, editing: false }, text: acceptedText, createdAt: scheduled,
            files: [acceptedImage, acceptedFile],
            comments: [{ id: 'source-accepted-comment', remark: '原队列批注', tag: '', createdAt: scheduled }] }],
        },
        checkpoint: {
          checkpoint: { runId: 'source-accepted-run', status: 'failed', startedAt: scheduled, nativeId: accepted.id,
            outboxId: 'source-accepted', delivered: true, recoveryDelivered: false, pendingHandoff: false,
            retryOriginal: false, resumeRequested: true, awaitingEvidence: false, handoffs: 0, prompt: acceptedText, options: {} },
          files: [acceptedImage, acceptedFile], nativeDocumentText: acceptedAttachmentNote,
          nativeImageInputs: [{ index: 0, path: acceptedImagePath, mime: acceptedImage.type }],
          plan: { action: 'continue-thread', reason: '验收检查点', nativeId: accepted.id },
        },
      })
      const pending = { id: 'source-pending', requestId: 'source-pending-request', state: 'pending', kind: 'message',
        channel: 'chat', steer: false, editing: false } as const
      const ambiguous = { ...pending, id: 'source-conflict', requestId: 'source-conflict-request' }
      batch.add({ session: { ...restorable, ...common, archived: false, name: '恢复旧队列', folder: 'shared', cwd },
        receipts: [
          { source: 'outbox', id: pending.id, requestId: pending.requestId, delivered: null },
          { source: 'outbox', id: ambiguous.id, requestId: ambiguous.requestId, delivered: null },
          { source: 'chat', id: ambiguous.requestId, requestId: null, delivered: true },
        ], messages: [],
        outbox: {
          state: { manualPaused: true, turnStatus: null, failedTurn: false, settings: {}, autoplan: false, hasDeliveryMetadata: true },
          rows: [
            { metadata: pending, text: '旧版尚未投递的请求', createdAt: scheduled - 1000, notBefore: scheduled,
              files: [{ name: 'queued-proof.txt', type: 'text/plain', bytes: Buffer.from('queued attachment') }], comments: [] },
            { metadata: ambiguous, text: '旧版回执冲突的请求', createdAt: scheduled, files: [], comments: [] },
          ],
        } })
      const legacyControls = ([
        { kind: 'pause', control: { resume_at: scheduled / 1000 } },
        { kind: 'pause', control: { resume_at: 0 } },
        { kind: 'model', control: { model: '', effort: '' } },
        { kind: 'model', control: { effort: 'high' } },
        { kind: 'model', control: { resource: 'legacy-backup', cwd: otherCwd, permission_mode: 'danger-full-access' } },
        { kind: 'message', control: undefined },
        { kind: 'model', control: { resource: '', cwd: join(root, 'missing-project'), permission_mode: 'read-only' } },
      ] as const).map((control, index) => ({ ...pending, ...control,
        id: 'old-control-' + index, requestId: 'old-control-request-' + index,
      }))
      batch.add({ session: { ...controls, ...common, archived: false, name: '恢复旧控制项', folder: 'shared',
        cwd, model: 'fixture-retired', effort: 'high' },
        receipts: legacyControls.map(row => ({ source: 'outbox', id: row.id, requestId: row.requestId, delivered: null })),
        messages: [], outbox: {
          state: { manualPaused: true, turnStatus: null, failedTurn: false, settings: {}, autoplan: false, hasDeliveryMetadata: true },
          rows: legacyControls.map((metadata, index) => ({ metadata,
            ...(index === 4 ? { controlSupplier: 'backup' } : index === 6 ? { controlSupplier: null } : {}),
            text: metadata.kind === 'message' ? '迁入运行设置后的请求' : '',
            createdAt: scheduled + index, files: [], comments: [] })),
        } })
      batch.add({ session: { ...locked, ...common, archived: true, name: '待核权限归档', folder: 'archive-only' },
        receipts: [],
        messages: [{ message: { id: 'old', role: 'user', text: '没有旧授权的归档正文', createdAt: common.updatedAt }, files: [] }] })
      batch.add({ session: { ...defaultArchive, ...common, archived: true, name: '旧默认权限归档', folder: 'legacy-default' },
        receipts: [], messages: [{ message: { id: 'old', role: 'user', text: '已核验旧默认权限的归档正文',
          createdAt: common.updatedAt }, files: [] }] })
      for (const { ai, id, legacyPermissionMode } of continuations) batch.add({
        session: { ai, id, legacyPermissionMode, ...common, archived: false, name: id, folder: 'shared', cwd },
        folder: { id: 'shared', name: 'shared', harness: 'codex', color: '#6e8099', writable: true },
        receipts: [], messages: [{ message: { id: 'old', role: 'user', text: '迁入的原会话', createdAt: common.updatedAt }, files: [] }],
      })
      batch.seal(evidence)
    } finally { staged.close() }
    Repository.sealLegacyAcl(file, binding, evidence, [
      { id: 'shared', owner: 'manager', grants: { manage: ['manager'], edit: ['editor'], read: ['reader'] } },
      { id: 'archive-only', owner: '', grants: { manage: [], edit: [], read: [] } },
      { id: 'legacy-default', owner: 'manager', grants: { manage: [], edit: [], read: [] }, legacyDefault: expectedIssuer === 'codeyun' },
    ])
    const sourceSha256 = await workspaceFileDigest(file)
    writeFileSync(join(sourceDir, 'legacy-acl.json'), JSON.stringify({
      format: 'lingnet-legacy-hosted-acl-v1', target: binding, evidenceSha256: evidence,
      databaseSha256: sourceSha256, sessions: 10, folders: 3,
    }))
    const start = (dir: string, mode: 'read' | 'write' | 'native') => spawn(process.execPath, ['server/main.ts'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env,
        LINGNET_RECOVERY: mode === 'read' ? '1' : '0', LINGNET_LEGACY_WRITE_REHEARSAL: mode === 'write' ? '1' : '0',
        LINGNET_LEGACY_HOSTED_TAKEOVER: mode === 'native' ? '1' : '0',
        LINGNET_LEGACY_FOLDER_DEFAULTS: mode === 'native' ? folderRepair : '',
        LINGNET_NATIVE: mode === 'native' ? '1' : '0', LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0',
        LINGNET_DATA_DIR: dir, LINGNET_LEGACY_URL: '', LINGNET_MOUNT_PATH: mount,
        LINGNET_HOST_VERIFY_URL: binding.verifier, LINGNET_HOST_ORIGIN: origin, LINGNET_ACL_REHEARSAL_ISSUER: binding.issuer,
        LINGNET_NODE_ID: '', LINGNET_NODE_TOKEN: '', LINGNET_NODE_NAME: '', LINGNET_PEER_INBOX: '0',
        LINGNET_PEER_TASKS: '0', LINGNET_QUOTA_URL: '', LINGNET_HOST_TOOL_APPROVALS: '0',
        LINGNET_CLAUDE_EXECUTABLE: resolve('tests/claude-catalog-fixture.mjs'), LINGNET_CLAUDE_HOME: join(root, 'claude'),
        LINGNET_CLAUDE_MODEL: 'fixture-haiku', LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_ENV_CATALOG_TEST_MODE: 'continuation',
        LINGNET_DSH_EXECUTABLE: resolve('tests/dsh-acp-fixture.mjs'), LINGNET_DSH_HOME: join(root, 'dsh'),
        LINGNET_DSH_MODEL: 'fixture-dsh', LINGNET_DSH_DISCOVER: '0',
        LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'), LINGNET_CODEX_HOME: join(root, 'codex'),
        LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_DISCOVER: '0',
        LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用供应"}]',
        LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(root, 'backup'), LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'fixture-fast',
        LINGNET_CODEX_SUPPLIER_BACKUP_MODEL_EFFORTS: '{"fixture-fast":["high"]}',
        LINGNET_CODEX_SUPPLIER_BACKUP_ENV_MODEL_TEST_LOG: turnsLog,
        LINGNET_CODEX_SUPPLIER_BACKUP_ENV_SUPPLIER_TEST_PROFILE: 'backup',
        LINGNET_CODEX_MODELS: 'fixture-retired', LINGNET_CODEX_MODEL_EFFORTS: '{"fixture-fast":["high"],"fixture-retired":["high"]}',
        LINGNET_WORKDIR: cwd, LINGNET_WORKDIRS: '[]', LINGNET_WORKDIR_ROOTS: JSON.stringify([root]),
        LINGNET_CODEX_ENV_MODEL_TEST_LOG: turnsLog,
        LINGNET_LEGACY_HOSTED_PERMISSION_MODES: '{"codex":["danger-full-access"]}' },
    })
    child = start(sourceDir, 'read')
    exited = once(child, 'close')
    runtime = await listening(child)
    const base = origin + mount
    const api = base + '/api'
    const bridge = api + '/host-session'
    const sessionUrl = api + '/sessions/codex/' + known.id
    const archiveUrl = api + '/sessions/codex/' + locked.id
    const login = (id: string) => context.request.post(bridge, { headers: { Authorization: 'Bearer ' + id, Origin: origin } })
    expect((await context.request.get(sessionUrl)).status()).toBe(401)
    expect((await login('reader')).status()).toBe(200)
    await page.goto(`${base}/#sessions/codex/${known.id}`)
    await expect(page.getByText('权限映射演练 · 只读')).toBeVisible()
    await expect(page.getByText('仅映射账号可见的正文')).toBeVisible()
    const link = await page.getByRole('link', { name: 'proof.txt' }).getAttribute('href')
    const fileUrl = new URL(link!, origin).href
    expect(await (await context.request.get(fileUrl)).text()).toBe('protected attachment')
    expect((await context.request.get(archiveUrl)).status()).toBe(404)
    for (const [account, role] of [['reader', 'read'], ['editor', 'edit'], ['manager', 'manage']]) {
      expect((await login(account!)).status()).toBe(200)
      const overview = await context.request.get(api + '/overview').then(response => response.json())
      expect(overview.folders.find((folder: { id: string }) => folder.id === 'shared'))
        .toMatchObject({ id: 'shared', permission: role, writable: false })
      expect((await context.request.post(api + '/submissions', { headers: { Origin: origin }, data: {} })).status()).toBe(405)
    }
    await page.reload()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0)
    issuer = expectedIssuer === 'codeyun' ? 'codehub' : 'codeyun'
    expect((await context.request.get(sessionUrl)).status()).toBe(503)
    issuer = expectedIssuer
    expect((await login('outside')).status()).toBe(200)
    expect((await context.request.get(sessionUrl)).status()).toBe(404)
    expect((await context.request.get(fileUrl)).status()).toBe(404)
    const listing = await context.request.get(api + '/archive').then(response => response.json())
    const defaultIds = listing.sessions.map((session: { id: string }) => session.id)
    expect(defaultIds).toEqual(expectedIssuer === 'codeyun' ? [defaultArchive.id] : [])
    expect((await context.request.get(api + '/sessions/codex/' + defaultArchive.id)).status())
      .toBe(expectedIssuer === 'codeyun' ? 200 : 404)
    if (expectedIssuer === 'codeyun') {
      await page.goto(`${base}/#sessions/codex/${defaultArchive.id}`)
      await expect(page.getByText('已核验旧默认权限的归档正文')).toBeVisible()
    }
    expect((await login('admin')).status()).toBe(200)
    expect((await context.request.get(archiveUrl)).status()).toBe(200)
    const readOnlyOrigin = runtime
    const writeFile = join(writeDir, 'preview.sqlite')
    copyFileSync(file, writeFile)
    expect(Repository.sealLegacyWriteRehearsal(writeFile, binding, evidence)).toBe(23)
    rehearsalChild = start(writeDir, 'write')
    rehearsalExited = once(rehearsalChild, 'close')
    runtime = await listening(rehearsalChild)
    expect((await login('editor')).status()).toBe(200)
    await page.goto(`${base}/#sessions/codex/${known.id}`)
    await page.reload()
    await expect(page.getByText('写入演练 · 投递禁用')).toBeVisible()
    const submit = (id: string, text = '写入验证', session: { ai: 'codex'; id: string } = known) => context.request.post(api + '/submissions', {
      headers: { Origin: origin }, multipart: { payload: JSON.stringify({ id, owner: 'editor', target: { session }, text }) },
    })
    for (const id of ['source-completed', 'source-run-request']) {
      const rejected = await submit(id)
      expect(rejected.status()).toBe(409)
      expect((await rejected.json()).detail).toContain('已有旧版投递回执')
    }
    expect((await submit('fresh-rehearsal')).status()).toBe(200)
    expect((await submit('fresh-rehearsal')).status()).toBe(200)
    await expect(page.getByText('写入验证', { exact: true })).toBeVisible()
    const stagedView = await (await context.request.get(sessionUrl)).json()
    expect(stagedView.queue).toMatchObject([{ id: 'fresh-rehearsal', state: 'pending' }])
    expect(stagedView.turn).toBeNull()
    runtime = readOnlyOrigin
    expect((await login('editor')).status()).toBe(200)
    await page.reload()
    await expect(page.getByText('权限映射演练 · 只读')).toBeVisible()
    await expect(page.getByText('写入验证', { exact: true })).toHaveCount(0)
    expect((await submit('after-rollback')).status()).toBe(405)

    await expect(stageLegacyHostedTakeover(sourceDir, nativeDir, false)).rejects.toThrow('旧版来源已停止投递')
    const takeover = { mode: 'native-takeover', issuer: binding.issuer, sessions: 10, held: 11, reservations: 23, checkpoints: 1 }
    const home = join(root, 'codex')
    mkdirSync(home)
    const proofRunner = { LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'), LINGNET_CODEX_HOME: home }
    const previousThreadFixture = process.env.MODEL_TEST_LEGACY_THREAD
    try {
      const thread = { id: accepted.id, source: 'appServer', turns: [
        { status: 'interrupted', startedAt: Math.ceil(scheduled / 1000), items: [
          { type: 'userMessage', content: [{ type: 'text', text: acceptedAttachmentNote }, { type: 'localImage', path: acceptedImagePath }] },
        ] },
      ] }
      process.env.MODEL_TEST_LEGACY_THREAD = JSON.stringify(thread).replace(JSON.stringify(acceptedAttachmentNote), JSON.stringify(acceptedText))
      await expect(stageLegacyHostedTakeover(sourceDir, join(root, 'rejected-native'), true, [accepted], proofRunner))
        .rejects.toThrow('原生记录无法确认旧版在途请求')
      process.env.MODEL_TEST_LEGACY_THREAD = JSON.stringify(thread)
      expect(await stageLegacyHostedTakeover(sourceDir, nativeDir, true, [accepted], proofRunner)).toMatchObject(takeover)
    } finally {
      if (previousThreadFixture === undefined) delete process.env.MODEL_TEST_LEGACY_THREAD
      else process.env.MODEL_TEST_LEGACY_THREAD = previousThreadFixture
    }
    expect(await verifyLegacyHostedTakeover(nativeDir)).toEqual({
      verified: true, issuer: binding.issuer, sessions: 10, held: 11, reservations: 23, checkpoints: 1,
    })
    const manifestPath = join(nativeDir, 'legacy-hosted-takeover.json')
    const manifest = readFileSync(manifestPath, 'utf8')
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(manifest), held: 0 }))
    await expect(verifyLegacyHostedTakeover(nativeDir)).rejects.toThrow('原生接管数据与清单不符')
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(manifest), sourceSha256: 'b'.repeat(64) }))
    await expect(verifyLegacyHostedTakeover(nativeDir)).rejects.toThrow('原生接管数据与清单不符')
    writeFileSync(manifestPath, manifest)
    expect(await workspaceFileDigest(file)).toBe(sourceSha256)
    const startNative = async () => {
      nativeChild = start(nativeDir, 'native')
      nativeExited = once(nativeChild, 'close')
      runtime = await listening(nativeChild)
      expect((await login('editor')).status()).toBe(200)
      await page.reload()
      await expect(page.getByText('原生接管演练')).toBeVisible()
    }
    await startNative()
    await expect(page.getByText('仅映射账号可见的正文')).toBeVisible()
    expect((await submit('source-run-request')).status()).toBe(409)
    expect((await submit('native-first', '原生接管新请求')).status()).toBe(200)
    await expect(page.getByText('模型更换后完成')).toHaveCount(1)
    const heldUrl = api + '/sessions/codex/' + held.id
    expect((await submit('old-held-message', '旧版暂停的请求', held)).status()).toBe(409)
    expect(await context.request.get(heldUrl).then(response => response.json())).toMatchObject({
      queuePaused: true, queue: [{ text: '旧版暂停的请求', state: 'uncertain' }], turn: null,
    })
    nativeChild!.kill()
    await nativeExited
    await startNative()
    await page.getByRole('textbox', { name: '消息' }).fill('重启后继续请求')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('模型更换后完成')).toHaveCount(2)
    const calls = readFileSync(turnsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(calls).toMatchObject([
      { model: 'fixture-fast', resumed: false, cwd, sandbox: 'danger-full-access' },
      { model: 'fixture-fast', resumed: true, cwd, sandbox: 'danger-full-access' },
    ])
    expect(calls[0].prompt).toContain('仅映射账号可见的正文')
    expect(calls[0].prompt).toContain('原生接管新请求')
    expect(calls[1].prompt).toContain('重启后继续请求')

    const restoredUrl = api + '/sessions/codex/' + restorable.id
    const restoredView = () => context.request.get(restoredUrl).then(response => response.json())
    const [original, conflict] = (await restoredView()).queue
    expect(original.deliveryEvidence).toMatchObject({ checkpoint: 'undelivered', decisions: ['restore-queue', 'discard'] })
    const reconcile = (id: string) => context.request.post(restoredUrl + '/queue/' + id + '/reconcile', {
      headers: { Origin: origin }, data: { confirmed: true, revision: 0, decision: 'restore-queue' },
    })
    expect((await login('reader')).status()).toBe(200)
    expect((await reconcile(original.id)).status()).toBe(403)
    expect((await login('editor')).status()).toBe(200)
    const restoreQueueHead = async () => {
      await page.getByRole('button', { name: '核对投递' }).click()
      const review = page.getByRole('dialog', { name: '核对投递' })
      await review.getByRole('radio', { name: '恢复旧版排队' }).check()
      await review.getByRole('checkbox').check()
      await review.getByRole('button', { name: '确认处理' }).click()
      await expect(review).toHaveCount(0)
    }
    await page.goto(`${base}/#sessions/codex/${restorable.id}`)
    await restoreQueueHead()
    expect(await restoredView()).toMatchObject({ queuePaused: true, turn: null, queue: [
      { id: original.id, state: 'pending', notBefore: scheduled, attachments: [{ name: 'queued-proof.txt' }] },
      { id: conflict.id, state: 'uncertain' },
    ] })
    expect((await reconcile(original.id)).status()).toBe(409)
    expect((await submit('source-pending-request', '旧版尚未投递的请求', restorable)).status()).toBe(409)
    expect(readFileSync(turnsLog, 'utf8').trim().split('\n')).toHaveLength(2)
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await expect(page.getByText('模型更换后完成')).toHaveCount(1)
    const recoveredCalls = readFileSync(turnsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(recoveredCalls).toHaveLength(3)
    expect(recoveredCalls[2]).toMatchObject({ sandbox: 'read-only', resumed: false })
    expect(recoveredCalls[2].prompt).toContain('旧版尚未投递的请求')
    expect(recoveredCalls[2].prompt).toContain('queued-proof.txt')
    expect(await restoredView()).toMatchObject({ queue: [
      { id: conflict.id, state: 'uncertain', deliveryEvidence: { decisions: ['discard'] } },
    ] })
    expect((await reconcile(conflict.id)).status()).toBe(409)
    expect(await context.request.get(restoredUrl + '/queue/reconciliations').then(response => response.json())).toMatchObject({
      decisions: [{ item: original.id, decision: 'restore-queue', actor: 'editor',
        sourceItem: 'source-pending', sourceRequest: 'source-pending-request' }],
    })
    const controlUrl = api + '/sessions/codex/' + controls.id
    const controlView = () => context.request.get(controlUrl).then(response => response.json())
    const controlPrefix = async (length: number) => {
      const view = await controlView()
      return { queuePaused: view.queuePaused, queue: view.queue.slice(0, length) }
    }
    const resumeQueue = async () => {
      await page.getByRole('button', { name: '继续', exact: true }).click()
    }
    await page.goto(`${base}/#sessions/codex/${controls.id}`)
    await restoreQueueHead()
    expect(await controlPrefix(4)).toMatchObject({ queuePaused: true, queue: [
      { state: 'pending', control: { kind: 'pause', resumeAt: scheduled } },
      { state: 'uncertain' }, { state: 'uncertain' }, { state: 'uncertain' },
    ] })
    const beforeManualPause = await controlView()
    const tooEarly = await context.request.post(controlUrl + '/queue/' + beforeManualPause.queue[2].id + '/reconcile', {
      headers: { Origin: origin }, data: { confirmed: true, revision: 0, decision: 'restore-queue' },
    })
    expect(tooEarly.status()).toBe(409)
    await restoreQueueHead()
    expect(await controlPrefix(4)).toMatchObject({ queuePaused: true, queue: [
      { state: 'pending', control: { kind: 'pause', resumeAt: scheduled } },
      { state: 'pending', control: { kind: 'pause', resumeAt: null } }, { state: 'uncertain' }, { state: 'uncertain' },
    ] })
    await resumeQueue()
    await expect.poll(async () => (await controlView()).queue.length).toBe(6)
    await expect(page.getByText('暂停在此处')).toBeVisible()
    expect(await controlPrefix(3)).toMatchObject({ queuePaused: false, queue: [
      { state: 'pending', control: { kind: 'pause', resumeAt: null } }, { state: 'uncertain' }, { state: 'uncertain' },
    ] })
    await page.getByRole('button', { name: '删除暂停器并立即继续' }).click()
    await restoreQueueHead()
    await expect(page.getByText('切换模型 · 运行器默认 · 强度 运行器默认')).toBeVisible()
    await resumeQueue()
    await expect.poll(async () => {
      const view = await controlView()
      return [view.session.model ?? null, view.session.effort ?? null, view.queue.length]
    }).toEqual([null, null, 4])
    await restoreQueueHead()
    await resumeQueue()
    await expect.poll(async () => {
      const view = await controlView()
      return [view.session.model ?? null, view.session.effort ?? null, view.queue.length, view.messages.length]
    }).toEqual([null, 'high', 3, 0])
    await restoreQueueHead()
    await restoreQueueHead()
    await restoreQueueHead()
    expect(await controlView()).toMatchObject({ queuePaused: true, queue: [
      { state: 'pending', control: { runtime: { supplier: 'backup', cwd: otherCwd, permissionMode: 'danger-full-access' } } },
      { state: 'pending', text: '迁入运行设置后的请求' },
      { state: 'pending', control: { runtime: { supplier: null, permissionMode: 'read-only' } } },
    ] })
    await resumeQueue()
    await expect(page.getByText('模型更换后完成')).toHaveCount(1)
    await expect.poll(async () => (await controlView()).queue.map((item: { state: string }) => item.state)).toEqual(['uncertain'])
    expect(await controlView()).toMatchObject({
      session: { supplier: 'backup', cwd: otherCwd, legacyPermissionMode: 'danger-full-access' },
      queue: [{ error: '请选择可用的工作目录' }],
    })
    const runtimeCalls = readFileSync(turnsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(runtimeCalls).toHaveLength(4)
    expect(runtimeCalls[3]).toMatchObject({ model: 'fixture-fast', cwd: otherCwd, supplier: 'backup', sandbox: 'danger-full-access' })
    const acceptedUrl = api + '/sessions/codex/' + accepted.id
    const acceptedView = () => context.request.get(acceptedUrl).then(response => response.json())
    await page.goto(`${base}/#sessions/codex/${accepted.id}`)
    expect(await acceptedView()).toMatchObject({ queuePaused: true, queue: [
      { state: 'uncertain', deliveryEvidence: { checkpoint: 'accepted', nativeId: accepted.id,
        decisions: ['resume-delivered', 'discard'] } },
    ] })
    await page.getByRole('button', { name: '核对投递' }).click()
    const acceptedReview = page.getByRole('dialog', { name: '核对投递' })
    await acceptedReview.getByRole('radio', { name: '已送达，继续原任务' }).check()
    await acceptedReview.getByRole('checkbox').check()
    await acceptedReview.getByRole('button', { name: '确认处理' }).click()
    await expect(acceptedReview).toHaveCount(0)
    await resumeQueue()
    await expect(page.getByText('模型更换后完成')).toHaveCount(1)
    const deliveredCalls = readFileSync(turnsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(deliveredCalls).toHaveLength(5)
    expect(deliveredCalls[4]).toMatchObject({ resumed: true })
    expect(deliveredCalls[4].prompt).toContain('继续完成原始请求')
    expect(deliveredCalls[4].prompt).not.toContain(acceptedText)
    const acceptedMessages = (await acceptedView()).messages as { id: string; text: string; attachments?: { id: string; name: string }[] }[]
    expect(acceptedMessages.map(message => message.text)).toEqual([acceptedText, '模型更换后完成'])
    expect(acceptedMessages[0]!.attachments).toMatchObject([{ name: acceptedImage.name }, { name: acceptedFile.name }])
    for (const [index, file] of [acceptedImage, acceptedFile].entries()) {
      const downloaded = await context.request.get(api + '/attachments/' + acceptedMessages[0]!.attachments![index]!.id)
      expect(downloaded.ok()).toBe(true)
      expect(await downloaded.body()).toEqual(file.bytes)
    }
    expect(await context.request.get(acceptedUrl + '/comments/' + acceptedMessages[0]!.id).then(response => response.json()))
      .toMatchObject({ phase: 'history', items: [{ remark: '原队列批注' }] })
    expect((await submit('source-accepted-request', acceptedText, accepted)).status()).toBe(409)

    expect((await login('admin')).status()).toBe(200)
    const hostHeaders = { Origin: origin }
    const created = await context.request.post(api + '/folders', { headers: hostHeaders,
      data: { name: '分组运行权限验收', harness: 'codex', cwd, permissionMode: 'danger-full-access' } })
    expect(created.status()).toBe(201)
    const group = await created.json()
    const groupUrl = api + '/folders/' + group.id
    expect((await context.request.put(groupUrl + '/permissions', { headers: hostHeaders,
      data: { manage: ['admin'], edit: ['editor'], read: [] } })).status()).toBe(200)
    expect((await context.request.patch(groupUrl, { headers: hostHeaders, data: { permissionMode: 'workspace-write' } })).status()).toBe(422)
    const draft = { ai: 'codex', id: 'folder-permission-draft', folder: group.id, parent: null }
    const submitDraft = (owner: string) => context.request.post(api + '/submissions', {
      headers: hostHeaders, multipart: { payload: JSON.stringify({ id: 'folder-permission-' + owner, owner,
        target: { draft }, text: '分组权限继承' }) },
    })
    const overview = () => context.request.get(api + '/overview').then(response => response.json())
    expect((await overview()).folders.find((item: { id: string }) => item.id === 'shared').displayLimit).toBe(20)
    expect((await overview()).folders.find((item: { id: string }) => item.id === group.id).draftPermissions.codex)
      .toMatchObject({ mode: 'danger-full-access', available: true, direct: true })
    expect((await login('editor')).status()).toBe(200)
    expect((await overview()).folders.find((item: { id: string }) => item.id === group.id).draftPermissions.codex)
      .toEqual({ mode: 'danger-full-access', available: false })
    expect((await submitDraft('editor')).status()).toBe(403)
    await page.goto(base + '/')
    await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: /^显示分组/ }).click()
    const visibility = page.getByRole('dialog', { name: '显示分组' })
    const editableGroup = visibility.getByRole('checkbox', { name: group.name })
    await expect(editableGroup).not.toBeChecked()
    await editableGroup.check()
    await visibility.getByRole('button', { name: '完成', exact: true }).click()
    await page.getByRole('button', { name: `新建 ${group.name} 会话` }).click()
    await page.getByRole('textbox', { name: '消息' }).fill('编辑者只读草稿')
    await expect(page.getByText('分组的「完全访问」不可用，本会话使用运行器默认权限。')).toBeVisible()
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('模型更换后完成')).toBeVisible()
    expect((await overview()).folders.find((item: { id: string }) => item.id === group.id).draftPermissions.codex)
      .toEqual({ mode: 'danger-full-access', available: false })
    expect((await login('admin')).status()).toBe(200)
    expect((await submitDraft('admin')).status()).toBe(200)
    const inherited = () => context.request.get(api + '/sessions/codex/' + draft.id).then(response => response.json())
    await expect.poll(async () => (await inherited()).messages?.length).toBe(2)
    expect((await inherited()).session.legacyPermissionMode).toBe('danger-full-access')
    const permissionCalls = readFileSync(turnsLog, 'utf8').trim().split('\n').slice(-2).map(line => JSON.parse(line))
    expect(permissionCalls.map(call => call.sandbox)).toEqual(['read-only', 'danger-full-access'])

    const submitContinuation = (owner: string, session: { ai: string; id: string }, overrides: object = {}) =>
      context.request.post(api + '/submissions', { headers: hostHeaders, multipart: {
        payload: JSON.stringify({ id: 'api-' + session.id, owner, target: { session }, text: '续问权限验收', ...overrides }),
      } })
    for (const { ai, id, reply, legacyPermissionMode } of continuations) {
      const target = { ai, id }
      const url = `${api}/sessions/${ai}/${id}`
      const view = () => context.request.get(url).then(response => response.json())
      const continuationPermission = ai === 'codex' ? 'read-only' : 'runner-default'
      expect((await login('reader')).status()).toBe(200)
      expect((await submitContinuation('reader', target, { continuationPermission })).status()).toBe(403)
      expect((await login('editor')).status()).toBe(200)
      expect((await submitContinuation('editor', target)).status()).toBe(422)
      expect((await submitContinuation('editor', target, { continuationPermission, codexPlan: true })).status()).toBe(422)
      expect(await view()).toMatchObject({ continuationPermission, session: { legacyPermissionMode } })
      if (ai === 'dsh') expect((await context.request.put(url + '/queue/paused', { headers: hostHeaders, data: { paused: true } })).ok()).toBe(true)
      await page.goto(`${base}/#sessions/${ai}/${id}`)
      await page.reload()
      const message = page.getByRole('textbox', { name: '消息' })
      const send = page.getByRole('button', { name: '发送', exact: true })
      await message.fill('续问权限验收')
      const fallbackLabel = ai === 'codex' ? '本会话使用只读权限' : '本会话使用运行器默认权限'
      await expect(page.getByText('原运行权限不可用，' + fallbackLabel + '。')).toBeVisible()
      await send.click()
      if (ai === 'dsh') {
        await expect.poll(async () => (await view()).queue[0]?.runnerDefaultPermission).toBe(true)
        nativeChild!.kill()
        await nativeExited
        await startNative()
        expect((await view()).queue).toMatchObject([{ state: 'pending', runnerDefaultPermission: true }])
        expect((await context.request.put(url + '/queue/paused', { headers: hostHeaders, data: { paused: false } })).ok()).toBe(true)
      }
      await expect(page.getByText(reply, { exact: true })).toBeVisible()
      expect(await view()).toMatchObject({ continuationPermission, session: { legacyPermissionMode }, queue: [] })
      if (ai === 'codex') {
        const latest = readFileSync(turnsLog, 'utf8').trim().split('\n').at(-1)!
        expect(JSON.parse(latest).sandbox).toBe('read-only')
      }
    }

    runtime = readOnlyOrigin
    expect((await login('editor')).status()).toBe(200)
    await page.goto(`${base}/#sessions/codex/${known.id}`)
    await page.reload()
    await expect(page.getByText('权限映射演练 · 只读')).toBeVisible()
    await expect(page.getByText('原生接管新请求')).toHaveCount(0)
    expect((await submit('after-native-rollback')).status()).toBe(405)
    expect(await restoredView()).toMatchObject({ queuePaused: true, queue: [
      { id: original.id, state: 'uncertain' }, { id: conflict.id, state: 'uncertain' },
    ] })
    expect(await workspaceFileDigest(file)).toBe(sourceSha256)
  } finally {
    host.closeAllConnections()
    await new Promise<void>(done => host.close(() => done()))
    if (child) { child.kill(); await exited }
    if (rehearsalChild) { rehearsalChild.kill(); await rehearsalExited }
    if (nativeChild) { nativeChild.kill(); await nativeExited }
    scratch.remove()
  }
})
