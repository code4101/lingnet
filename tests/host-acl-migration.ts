import { expect, type Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { hostedRollbackCodex, rehearseHostNativeRollback } from './host-native-rollback.ts'
import { listening } from './peer-fixture.ts'

const legacySession = { ai: 'codex', id: '11111111-2222-3333-4444-555555555555' } as const
const archivedSession = { ai: 'codex', id: '88888888-7777-6666-5555-444444444444', answer: '旧版归档答复',
  toolOutput: '归档工具结果📎'.repeat(130) + '\n隔离回切原始尾部' } as const
export const fixtureAclExportToken = 'isolated-host-acl-export'
const roles = ['manage', 'edit', 'read'] as const
export type FixtureAccount = { id: string; token: string }

export async function rehearseHostAcl(options: {
  page: Page; scratch: string; origin: string; mount: string; legacy: string
  legacyPython: string; legacyRoot: string; legacyData: string
  verifier: string; issuer: 'codeyun' | 'codehub'; admin: string
  accounts: Record<(typeof roles)[number] | 'outside', FixtureAccount>
  mountCandidate(runtime: string, cutover?: boolean): Promise<void>
  stopLegacy(): Promise<void>
  startLegacyMirror(accounts: string): Promise<{ origin: string; data: string }>
  restoreLegacy(): Promise<void>
}) {
  const { origin, mount, page, scratch, accounts, verifier, issuer } = options
  const legacyAdmin = options.legacy + '/api/lingnet/admin'
  const sourceAccounts = ['old-manager', 'old-editor', 'old-reader']
  const callLegacy = async (path: string, method = 'GET', data?: object, token = fixtureAclExportToken, status = 200) => {
    const result = await fetch(legacyAdmin + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(7000),
    })
    const body = await result.text()
    expect(result.status, path + ' ' + body).toBe(status)
    return JSON.parse(body)
  }
  const folder = await callLegacy('/sessions/folders', 'POST', { name: '旧版共享演练' })
  const sourceGrants = { manage: [sourceAccounts[0]], edit: [sourceAccounts[1]], read: [sourceAccounts[2]] }
  const folderPath = '/sessions/folders/' + encodeURIComponent(folder.id) + '/permissions'
  await callLegacy(folderPath, 'PUT', sourceGrants)
  await callLegacy('/sessions/codex/' + legacySession.id + '/move', 'POST', { folder: folder.id })
  const oldAcl = await callLegacy(folderPath)
  expect(oldAcl).toMatchObject({ owner: sourceAccounts[0], permissions: sourceGrants })
  const outbox = '/outbox/codex/' + legacySession.id
  await callLegacy(outbox + '/paused', 'PUT', { paused: true })
  await callLegacy(outbox + '/autoplan', 'PUT', { on: true, model: 'fixture-planner', effort: 'medium' })
  await callLegacy(outbox, 'POST', { channel: 'chat', id: 'legacy-acl-pending', text: '旧版暂停的待发消息' })
  await callLegacy(outbox, 'POST', { channel: 'chat', id: 'legacy-acl-removed', text: '旧版已删除的待发消息' })
  await callLegacy(outbox + '/legacy-acl-removed', 'DELETE')
  const memoPath = '/chat/codex/sessions/' + legacySession.id + '/memos'
  const editedMemo = await callLegacy(memoPath, 'POST', { text: '旧版原备忘' }, fixtureAclExportToken, 201)
  const removedMemo = await callLegacy(memoPath, 'POST', { text: '将在新版删除的备忘' }, fixtureAclExportToken, 201)
  const oldMessagePath = '/chat/codex/sessions/' + legacySession.id
  const legacyHistory = await callLegacy(oldMessagePath + '/messages')
  const excerptMessage = legacyHistory.items.find((item: { kind: string }) => item.kind === 'text').mid as string
  const legacyQuestion = legacyHistory.items.find((item: { kind: string }) => item.kind === 'user').mid as string
  await callLegacy(oldMessagePath + '/excerpts/' + encodeURIComponent(excerptMessage), 'PUT')
  await callLegacy('/favorites', 'POST', { ai: 'codex', session_id: legacySession.id, message_id: excerptMessage })
  const oldComment = { ai: 'codex', session_id: legacySession.id, message_id: excerptMessage }
  const editedComment = await callLegacy('/feedback', 'POST', { ...oldComment, remark: '旧评论原文', tag: '回切演练' })
  const removedComment = await callLegacy('/feedback', 'POST', { ...oldComment, remark: '将在新版删除的评论' })
  expect(editedComment.item?.id).toMatch(/^[a-f0-9]{32}$/)
  expect(removedComment.item?.id).toMatch(/^[a-f0-9]{32}$/)

  const mapping = join(scratch, 'mapping.json')
  const sourceRoster = join(scratch, 'source-accounts.json')
  const batch = join(scratch, 'legacy-batch')
  const candidate = join(scratch, 'acl-candidate')
  const writeCandidate = join(scratch, 'write-candidate')
  const native = join(scratch, 'native-candidate')
  const empty = await callLegacy('/sessions/folders', 'POST', { name: '旧版空分组' }, options.admin)
  expect(empty.id).not.toBe(folder.id)
  const whole = await callLegacy('/sessions', 'GET', undefined, options.admin)
  writeFileSync(sourceRoster, JSON.stringify(whole.users))
  const documentRoot = join(scratch, 'document-references')
  mkdirSync(documentRoot)
  const oldDocument = join(realpathSync(documentRoot), '旧引用.txt')
  const nextDocument = join(realpathSync(documentRoot), '新引用.txt')
  writeFileSync(oldDocument, '旧文件')
  writeFileSync(nextDocument, '新文件')
  expect(await callLegacy(oldMessagePath + '/documents', 'POST', { path: oldDocument, kind: 'file' }, options.admin))
    .toMatchObject({ path: oldDocument })
  const hidden = whole.folders.filter((row: { id: string }) => row.id !== folder.id).map((row: { id: string }) => row.id)
  expect(hidden).toContain(empty.id)
  writeFileSync(mapping, JSON.stringify({ target: { origin, verifier, issuer }, superuserOnly: hidden,
    accounts: [...roles.map((role, index) => ({ source: sourceAccounts[index], target: accounts[role].id })),
      { source: whole.viewer.id, target: whole.viewer.id }],
    privateDocuments: [{ source: whole.viewer.id, tokenEnv: 'LINGNET_LEGACY_DOCUMENT_TOKEN_ADMIN', sessions: [legacySession] }],
    privateCards: [{ source: sourceAccounts[0], sessions: [legacySession] }] }))
  const recovery = async (legacyOrigin: string, ...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, ['server/recovery-cli.ts', ...args], {
      windowsHide: true, timeout: 30_000, env: { ...process.env, LINGNET_LEGACY_URL: legacyOrigin,
        LINGNET_LEGACY_TOKEN: options.admin, LINGNET_TARGET_ADMIN_TOKEN: options.admin,
        LINGNET_RUNTIME_HOLD_TOKEN: options.admin,
        LINGNET_LEGACY_DOCUMENT_TOKEN_ADMIN: options.admin,
        PYTHONPATH: options.legacyRoot, PYTHONUTF8: '1' },
    })
    return JSON.parse(result.stdout)
  }
  const cli = (...args: string[]) => recovery(options.legacy, ...args)
  expect(await cli('stage-legacy-directory', batch,
    '--delivery-python', options.legacyPython, '--delivery-data', options.legacyData))
    .toMatchObject({ completeDirectory: true, sessions: 1, messages: 2, outboxItems: 1, autoPlanSessions: 1 })
  const acl = await cli('stage-legacy-acl', batch, mapping, candidate, '--verify-target-accounts',
    '--cards-python', options.legacyPython, '--cards-data', options.legacyData)
  expect(acl.accountAudit).toMatchObject({ verified: true, canonicalReady: issuer === 'codeyun', accounts: 4, blocked: [] })
  expect(acl.privateDocuments).toBe(1)
  expect(acl.privateCards).toEqual({ memos: 2, excerpts: 1 })
  expect(await cli('verify-legacy-acl', candidate)).toMatchObject({ verified: true, issuer, sessions: 1, folders: whole.folders.length })
  const staged = await cli('stage-legacy-write-rehearsal', candidate, writeCandidate)
  expect(staged).toMatchObject({ mode: 'write-rehearsal', issuer, sessions: 1 })
  expect(staged.reservations).toBeGreaterThanOrEqual(2)
  expect(await callLegacy(folderPath)).toMatchObject(oldAcl)

  const runtimes: { process: ReturnType<typeof spawn>; exited: Promise<unknown> }[] = []
  async function start(directory: string, writable: boolean) {
    const runtime = spawn(process.execPath, ['server/main.ts'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
        ...process.env, LINGNET_IN_MEMORY: '0', LINGNET_NATIVE: '0', LINGNET_RECOVERY: writable ? '0' : '1',
        LINGNET_LEGACY_URL: '', LINGNET_LEGACY_WRITE_REHEARSAL: writable ? '1' : '0', LINGNET_PORT: '0',
        LINGNET_DATA_DIR: directory, LINGNET_HOST_VERIFY_URL: verifier, LINGNET_HOST_ORIGIN: origin,
        LINGNET_ACL_REHEARSAL_ISSUER: issuer, LINGNET_MOUNT_PATH: mount,
        LINGNET_NODE_ID: '', LINGNET_NODE_TOKEN: '', LINGNET_PEER_INBOX: '0',
      },
    })
    runtimes.push({ process: runtime, exited: once(runtime, 'close') })
    return listening(runtime)
  }
  try {
    const readOrigin = await start(candidate, false)
    await options.mountCandidate(readOrigin)
    const base = origin + mount
    const api = base + '/api'
    const session = api + '/sessions/codex/' + legacySession.id
    const managerHeaders = { Authorization: 'Bearer ' + accounts.manage.token }
    const permissions = await page.request.get(api + '/folders/' + encodeURIComponent(folder.id) + '/permissions', { headers: managerHeaders })
    expect(permissions.status()).toBe(200)
    expect(await permissions.json()).toMatchObject({ owner: accounts.manage.id,
      permissions: { manage: [accounts.manage.id], edit: [accounts.edit.id], read: [accounts.read.id] } })
    for (const role of [...roles, 'outside'] as const) {
      const headers = { Authorization: 'Bearer ' + accounts[role].token }
      const overview = await page.request.get(api + '/overview', { headers })
      expect(overview.status()).toBe(200)
      const folders = (await overview.json()).folders
      if (role === 'outside') expect(folders).toEqual([])
      else expect(folders).toMatchObject([{ id: folder.id, permission: role, writable: false }])
      const history = await page.request.get(session, { headers })
      expect(history.status()).toBe(role === 'outside' ? 404 : 200)
      if (role !== 'outside') {
        const conversation = await history.json()
        expect(conversation.messages.map((message: { text: string }) => message.text)).toEqual(['旧问题', '旧回答'])
        expect(conversation.queue).toMatchObject([{ text: '旧版暂停的待发消息', state: 'uncertain',
          legacy: { id: 'legacy-acl-pending', state: 'pending' } }])
        expect(conversation.queuePaused).toBe(true)
      }
    }
    const readerHeaders = { Origin: origin, Authorization: 'Bearer ' + accounts.read.token }
    await page.goto(base + '/#sessions/codex/' + legacySession.id)
    const bridge = await page.request.post(api + '/host-session', { headers: readerHeaders })
    expect(bridge.status()).toBe(200)
    await page.reload()
    await expect(page.getByText('权限映射演练 · 只读')).toBeVisible()
    await expect(page.getByText('旧回答', { exact: true })).toBeVisible()
    expect((await page.request.post(api + '/submissions', { headers: readerHeaders, data: {} })).status()).toBe(405)

    await page.goto('about:blank')
    await options.mountCandidate(await start(writeCandidate, true))
    const editorHeaders = { Origin: origin, Authorization: 'Bearer ' + accounts.edit.token }
    expect((await page.request.post(api + '/host-session', { headers: editorHeaders })).status()).toBe(200)
    await page.goto(base + '/#sessions/codex/' + legacySession.id)
    await expect(page.getByText('写入演练 · 投递禁用')).toBeVisible()
    const fresh = { ai: 'codex', id: 'acl-rehearsal-new', folder: folder.id, parent: null }
    const submit = (id: string, account = accounts.edit, target: object = { session: legacySession }, content = '验收写入') =>
      page.request.post(api + '/submissions', {
        headers: { Origin: origin, Authorization: 'Bearer ' + account.token },
        multipart: { payload: JSON.stringify({ id, owner: account.id, target, text: content }) },
      })
    for (const id of ['legacy-acl-pending', 'legacy-acl-removed']) {
      const rejected = await submit(id)
      expect(rejected.status()).toBe(409)
      expect((await rejected.json()).detail).toContain('已有旧版投递回执')
    }
    expect((await submit('attempt-reader', accounts.read, { draft: fresh })).status()).toBe(403)
    expect((await submit('attempt-outside', accounts.outside, { draft: fresh })).status()).toBe(404)
    const freshId = 'acl-rehearsal-fresh'
    for (let attempt = 0; attempt < 2; attempt++) {
      const accepted = await submit(freshId, accounts.edit, { draft: fresh })
      expect(accepted.status(), await accepted.text()).toBe(200)
    }
    expect((await submit(freshId, accounts.edit, { draft: fresh }, '同编号的其他内容')).status()).toBe(409)
    const freshPath = api + '/sessions/codex/' + fresh.id
    const newView = await page.request.get(freshPath, { headers: editorHeaders })
    expect(newView.status()).toBe(200)
    expect(await newView.json()).toMatchObject({
      queuePaused: false, turn: null, messages: [],
      queue: [{ id: freshId, state: 'pending', text: '验收写入' }],
    })

    await page.goto('about:blank')
    await options.mountCandidate(readOrigin)
    expect((await page.request.post(api + '/host-session', { headers: readerHeaders })).status()).toBe(200)
    await page.goto(base + '/#sessions/codex/' + legacySession.id)
    await expect(page.getByText('权限映射演练 · 只读')).toBeVisible()
    await expect(page.getByText('旧回答', { exact: true })).toBeVisible()
    expect((await page.request.get(freshPath, { headers: editorHeaders })).status()).toBe(404)
    expect((await submit('after-acl-rollback')).status()).toBe(405)
    expect(await cli('verify-legacy-acl', candidate)).toMatchObject({ verified: true, sessions: 1 })
    expect(await callLegacy(folderPath)).toMatchObject(oldAcl)
    expect(await callLegacy(outbox)).toMatchObject({ paused: true, items: [{ id: 'legacy-acl-pending', state: 'pending' }] })
    await page.goto('about:blank')
    const goalHome = join(scratch, 'legacy-runner-home', '.codex')
    mkdirSync(goalHome, { recursive: true })
    const goals = new DatabaseSync(join(goalHome, 'goals_1.sqlite'))
    try {
      goals.exec(`CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, objective TEXT, status TEXT,
        token_budget INTEGER, tokens_used INTEGER, time_used_seconds INTEGER, updated_at_ms INTEGER)`)
    } finally { goals.close() }
    const codeyunArchive = issuer === 'codeyun'
    if (codeyunArchive) {
      const stamp = '2026-11-01T02:00:00Z'
      const events: { type: string; payload: object }[] = [
        { type: 'session_meta', payload: { id: archivedSession.id, cwd: scratch, timestamp: stamp, source: 'cli' } },
        ...[['UserMessage', 'archive-question', '旧版归档问题'], ['AgentMessage', 'archive-answer', archivedSession.answer]]
          .map(([type, id, text]) => ({ type: 'event_msg', payload: { type: 'item_completed',
            item: { type, id, content: [{ type: 'text', text }] } } }))]
      events.splice(2, 0, { type: 'event_msg', payload: { type: 'item_completed', item: {
        type: 'CommandExecution', id: 'archive-tool', command: 'fixture', status: 'completed',
        aggregated_output: archivedSession.toolOutput, exit_code: 1,
      } } })
      const home = join(scratch, 'legacy-runner-home', '.codex', 'sessions', '2026', '11', '01')
      writeFileSync(join(home, `rollout-2026-11-01T02-00-00-${archivedSession.id}.jsonl`),
        events.map(event => JSON.stringify({ ...event, timestamp: stamp })).join('\n') + '\n', { flag: 'wx' })
    }
    const mirror = await options.startLegacyMirror(sourceRoster)
    const stoppedBatch = join(scratch, 'stopped-batch')
    const stoppedAcl = join(scratch, 'stopped-acl')
    const stoppedCli = (...args: string[]) => recovery(mirror.origin, ...args)
    try {
      expect((await fetch(mirror.origin + '/api/lingnet/admin' + outbox, { method: 'POST' })).status).toBe(405)
      const mirrorPath = mirror.origin + '/api/lingnet/admin/migration-mirror'
      expect((await fetch(mirrorPath, { headers: { Authorization: 'Bearer ' + fixtureAclExportToken } })).status).toBe(401)
      expect((await fetch(mirrorPath, { headers: { Authorization: 'Bearer ' + accounts.read.token } })).status)
        .toBe(issuer === 'codehub' ? 403 : 200)
      const archived = codeyunArchive ? 1 : 0
      if (codeyunArchive) {
        const ordinary = { Authorization: 'Bearer ' + accounts.outside.token }
        const mirrorAdmin = mirror.origin + '/api/lingnet/admin'
        const history = await fetch(mirrorAdmin + '/sessions/history', { headers: ordinary })
        expect(history.status).toBe(200)
        expect(await history.json()).toMatchObject({ items: [expect.objectContaining({ id: archivedSession.id })] })
        const oldConversation = await fetch(mirrorAdmin + '/chat/codex/sessions/' + archivedSession.id + '/messages', { headers: ordinary })
        expect(oldConversation.status).toBe(200)
        expect(JSON.stringify(await oldConversation.json())).toContain(archivedSession.answer)
      }
      expect(await stoppedCli('stage-legacy-directory', stoppedBatch, '--stopped-source',
        '--delivery-python', options.legacyPython, '--delivery-data', mirror.data))
        .toMatchObject({ completeDirectory: true, sessions: 1 + archived, messages: 2 + 2 * archived,
          archivedSessions: archived, outboxItems: 1, autoPlanSessions: 1 })
      const stoppedPolicy = await stoppedCli('stage-legacy-acl', stoppedBatch, mapping, stoppedAcl, '--verify-target-accounts',
        '--cards-python', options.legacyPython, '--cards-data', mirror.data)
      if (codeyunArchive) expect(stoppedPolicy.archiveAudience).toBe('codeyun')
      expect(await stoppedCli('stage-legacy-hosted-takeover', stoppedAcl, native, '--source-stopped',
        '--goal-source', stoppedBatch, options.legacyPython, mirror.data))
        .toMatchObject({ terminalOutbox: { node: 'ln-legacy-fixture', items: 0 } })
      expect(await stoppedCli('audit-legacy-private-scope', options.legacyPython, mirror.data, '--compare', stoppedBatch, mapping))
        .toMatchObject({ complete: true, gaps: 0, memos: 2, excerpts: 1, documents: 1 })
      expect(await stoppedCli('verify-legacy-hosted-takeover', native, '--complete-baseline', stoppedAcl, stoppedBatch,
        '--stopped-delivery', options.legacyPython, mirror.data, '--stopped-source', mirror.origin, '--private-mapping', mapping))
        .toMatchObject({ verified: true, issuer, completeDirectory: true, stoppedDeliveryMatches: true, stoppedSourceMatches: true,
          stoppedPrivateMatches: true, stoppedPrivateScopeComplete: true, sourceNode: 'ln-legacy-fixture', sessions: 1 + archived, held: 1 })
    } finally { await options.stopLegacy() }
    if (hostedRollbackCodex) {
      await rehearseHostNativeRollback({ ...options, folder: folder.id, editor: accounts.edit, native, acl: stoppedAcl, batch: stoppedBatch, cli,
        ...(codeyunArchive ? { archive: { ...archivedSession, account: accounts.outside } } : {}),
        documentRoot, oldDocument, nextDocument,
        memoOwner: accounts.manage, memoSession: legacySession, editedMemo: editedMemo.id, removedMemo: removedMemo.id,
        excerptMessage, legacyQuestion, legacyExcerpts: (session: string) => callLegacy('/chat/codex/sessions/' + session + '/excerpts'),
        editedComment: editedComment.item.id, removedComment: removedComment.item.id,
        legacyMemos: (session: string) => callLegacy('/chat/codex/sessions/' + session + '/memos'),
        legacyGet: (path: string) => callLegacy(path, 'GET', undefined, options.admin) })
      expect(await callLegacy(outbox)).toMatchObject({ paused: true, items: [{ id: 'legacy-acl-pending', state: 'pending' }] })
    }
  } finally {
    await page.goto('about:blank').catch(() => {})
    await Promise.all(runtimes.map(async runtime => {
      runtime.process.kill()
      await runtime.exited
    }))
  }
}
