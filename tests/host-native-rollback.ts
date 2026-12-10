import { expect, type Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { chooseSidebarCategory } from './context-menu.ts'
import type { FixtureAccount } from './host-acl-migration.ts'
import { sendCodexFixtureReply } from './host-peer-tasks.ts'
import { listening } from './peer-fixture.ts'
import { rollbackTextFile } from './native-candidate-fixture.ts'

const execute = promisify(execFile)
export const hostedRollbackCodex = process.env.LINGNET_TEST_LEGACY_CODEX ?? process.env.LINGNET_SMOKE_CODEX
const fresh = { ai: 'codex', id: '55555555-2222-3333-4444-555555555555' }
const prompt = '原生切换期间完成的输入'
const reply = '原生切换期间完成的答复'
const archivePrompt = '从旧版归档接着提问'
const archivePending = { id: 'resumed-archive-pending', text: '归档续问后的待发消息' }
const pending = { id: 'native-rollback-pending', text: '原生切换期间排队的输入' }
const plannedIds = ['one', 'two', 'three', 'four'].map(part => 'native-rollback-plan-' + part)
const plannedTask = '随回切恢复的派生任务'
const memoText = '新版改好的备忘'
const freshMemoText = '原生切换期间新增的备忘'
const excerptText = '新版改好的摘录'
const freshExcerptText = '原生切换期间新增的摘录'
const automaticTitle = '切换前已运行的 Claude 会话'
const automaticPrompt = '自动会话原生记录'
const automaticFinal = '自动会话退出前的最后答复'
const offlinePrompt = '候选未启动时完成的 Claude 会话'

function stageAutomaticRegistration(scratch: string) {
  const home = join(scratch, 'original-claude')
  const id = randomUUID()
  const offlineId = randomUUID()
  const registrations = join(home, 'sessions')
  const project = join(home, 'projects', 'fixture')
  mkdirSync(registrations, { recursive: true })
  mkdirSync(project, { recursive: true })
  const registration = join(registrations, process.pid + '.json')
  writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: id, kind: 'interactive',
    entrypoint: 'sdk', name: automaticTitle, cwd: scratch, status: 'idle', updatedAt: Date.now() }))
  const transcript = join(project, id + '.jsonl')
  writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(),
    sessionId: id, message: { role: 'user', content: automaticPrompt } }) + '\n')
  writeFileSync(join(project, offlineId + '.jsonl'), JSON.stringify({ type: 'user', uuid: randomUUID(), cwd: scratch,
    sessionId: offlineId, message: { role: 'user', content: offlinePrompt } }) + '\n')
  return { home, id, registration, transcript, offlineId }
}

export async function rehearseHostNativeRollback(options: {
  page: Page; scratch: string; origin: string; mount: string; verifier: string; issuer: 'codeyun' | 'codehub'
  legacyPython: string; legacyRoot: string; legacyData: string; folder: string; editor: FixtureAccount; admin: string
  memoOwner: FixtureAccount; memoSession: { ai: string; id: string }; editedMemo: string; removedMemo: string
  excerptMessage: string; legacyQuestion: string; legacyExcerpts(session: string): Promise<unknown>
  editedComment: string; removedComment: string
  documentRoot: string; oldDocument: string; nextDocument: string
  archive?: { ai: string; id: string; answer: string; toolOutput: string; account: FixtureAccount }
  native: string; acl: string; batch: string
  cli(...args: string[]): Promise<unknown>
  mountCandidate(runtime: string, cutover: boolean): Promise<void>
  restoreLegacy(): Promise<void>
  legacyGet(path: string): Promise<any>
  legacyMemos(session: string): Promise<unknown>
}) {
  const { page, scratch, origin, mount, editor } = options
  expect(hostedRollbackCodex).toBeTruthy()
  const home = join(scratch, 'native-codex')
  mkdirSync(home)
  const requests: string[] = []
  const provider = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer isolated-web-rollback') {
      return res.writeHead(401).end()
    }
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    sendCodexFixtureReply(res, body.includes('待排序消息') ? JSON.stringify({
      order: [pending.id], parallel: [{ ids: plannedIds, task: plannedTask }],
    }) : reply)
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  if (!address || typeof address === 'string') throw new Error('隔离模型服务未启动')
  writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
check_for_update_on_startup = false
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Hosted web rollback"
base_url = "http://127.0.0.1:${address.port}/v1"
env_key = "TEST_WEB_ROLLBACK_KEY"
wire_api = "responses"
`)

  const stop = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
  const holdMarker = join(scratch, 'native.hold')
  const backup = join(scratch, 'native-stopped-backup')
  const automatic = stageAutomaticRegistration(scratch)
  const runner = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stop), 'server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
      ...process.env, LINGNET_IN_MEMORY: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_LEGACY_WRITE_REHEARSAL: '0', LINGNET_LEGACY_HOSTED_TAKEOVER: '1', LINGNET_PORT: '0',
      LINGNET_DATA_DIR: options.native, LINGNET_HOST_VERIFY_URL: options.verifier, LINGNET_HOST_ORIGIN: origin,
      LINGNET_MIGRATION_HOLD_FILE: holdMarker,
      LINGNET_ACL_REHEARSAL_ISSUER: options.issuer, LINGNET_MOUNT_PATH: mount,
      LINGNET_NODE_ID: '', LINGNET_NODE_TOKEN: '', LINGNET_PEER_INBOX: '0', LINGNET_PEER_TASKS: '0',
      LINGNET_WORKDIR: scratch, LINGNET_WORKDIRS: '[]', LINGNET_WORKDIR_ROOTS: '[]', LINGNET_COMBINATION_FILE: '',
      LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: hostedRollbackCodex, LINGNET_CODEX_MODEL: 'gpt-5.5',
      LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_SUPPLIERS: '[]',
      LINGNET_CODEX_ENV_TEST_WEB_ROLLBACK_KEY: 'isolated-web-rollback',
      LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
      LINGNET_TERMINAL_CLAUDE_HOME: automatic.home, LINGNET_LEGACY_AUTOMATIC_SESSIONS: '1',
      LINGNET_DOCUMENT_ROOTS: JSON.stringify([options.documentRoot]),
    },
  })
  const exited = once(runner, 'close')
  let freshExcerptMessage = ''
  let plannedSession = ''
  let createdCategory = ''
  try {
    const candidateOrigin = await listening(runner)
    await options.mountCandidate(candidateOrigin, true)
    await page.goto(origin + '/cluster/lingnet')
    const iframe = page.frameLocator('iframe[title="灵网隔离预演"]')
    await expect(iframe.locator('main.workspace')).toBeVisible({ timeout: 30_000 })
    const api = origin + mount + '/api'
    const headers = { Origin: origin, Authorization: 'Bearer ' + editor.token }
    const automaticPath = api + '/sessions/claude-code/' + automatic.id
    const offlinePath = api + '/sessions/claude-code/' + automatic.offlineId
    if (options.issuer === 'codeyun') {
      const result = await page.request.get(automaticPath, { headers })
      expect(result.status(), await result.text()).toBe(200)
      expect(await result.json()).toMatchObject({
        session: { id: automatic.id, liveTerminal: 'automatic' },
        messages: [expect.objectContaining({ text: automaticPrompt })],
      })
      if (!(await iframe.getByRole('complementary', { name: '会话列表' }).isVisible())) {
        await iframe.getByRole('button', { name: '会话列表', exact: true }).click()
      }
      await chooseSidebarCategory(page, '自动', false, iframe)
      await iframe.getByText(automaticTitle, { exact: true }).click()
      await expect(iframe.getByText(automaticPrompt, { exact: true })).toBeVisible()
      appendFileSync(automatic.transcript, JSON.stringify({ type: 'assistant', uuid: randomUUID(),
        sessionId: automatic.id, message: { role: 'assistant', content: [{ type: 'text', text: automaticFinal }] } }) + '\n')
      unlinkSync(automatic.registration)
      await expect.poll(async () => {
        const overview = await page.request.get(api + '/overview', { headers })
        expect(overview.ok()).toBe(true)
        return (await overview.json()).sessions.filter((row: { id: string }) => row.id === automatic.id)
          .map((row: { archived?: boolean }) => row.archived)
      }).toEqual([true])
      const archived = await page.request.get(api + '/archive?q=' + automatic.id, { headers })
      expect(archived.status()).toBe(200)
      expect(await archived.json()).toMatchObject({
        sessions: [expect.objectContaining({ id: automatic.id, archived: true })],
      })
      await page.goto(origin + '/cluster/lingnet#sessions/claude-code/' + automatic.id)
      await expect(iframe.getByText(automaticFinal, { exact: true })).toBeVisible()
      await expect.poll(async () => {
        const archive = await page.request.get(api + '/archive?q=' + automatic.offlineId, { headers })
        return archive.ok() ? (await archive.json()).sessions : []
      }).toMatchObject([{ id: automatic.offlineId, archived: true, name: offlinePrompt }])
      await page.goto(origin + '/cluster/lingnet#sessions/claude-code/' + automatic.offlineId)
      await expect(iframe.getByRole('article').getByText(offlinePrompt, { exact: true })).toBeVisible()
    } else {
      const opened = await page.request.get(automaticPath, { headers })
      expect(opened.status()).toBe(404)
      expect((await page.request.get(offlinePath, { headers })).status()).toBe(404)
    }
    if (options.archive) {
      const { ai, id, answer, toolOutput, account } = options.archive
      const ordinary = { Origin: origin, Authorization: 'Bearer ' + account.token }
      const history = await page.request.get(api + '/sessions/' + ai + '/' + id, { headers: ordinary })
      expect(history.status()).toBe(200)
      const archived = await history.json()
      expect(archived).toMatchObject({ session: { archived: true },
        messages: expect.arrayContaining([expect.objectContaining({ text: answer })]) })
      const activity = archived.messages.flatMap((message: { activity?: { name: string }[] }) => message.activity ?? [])
      expect(activity).toMatchObject([{ name: 'Bash', status: 'failed', output: {
        length: [...toolOutput].length, full: { id: expect.any(String) },
      } }])
      const attachment = await page.request.get(api + '/attachments/' + activity[0].output.full.id, { headers: ordinary })
      expect(attachment.status()).toBe(200)
      expect(gunzipSync(await attachment.body()).toString('utf8')).toBe(toolOutput)
      const privateSession = await page.request.get(api + '/sessions/codex/' + options.memoSession.id, { headers: ordinary })
      expect(privateSession.status()).toBe(404)
    }
    const submit = async (id: string, text: string, target: object, reopenArchived?: true, attach?: true) => {
      const response = await page.request.post(api + '/submissions', {
        headers, multipart: {
          payload: JSON.stringify({ id, text, target, owner: editor.id, reopenArchived }),
          ...(attach ? { files: { name: rollbackTextFile.name, mimeType: rollbackTextFile.type, buffer: rollbackTextFile.bytes } } : {}),
        },
      })
      expect(response.status(), await response.text()).toBe(200)
    }
    const session = api + '/sessions/' + fresh.ai + '/' + fresh.id
    const view = async () => {
      const response = await page.request.get(session, { headers })
      expect(response.status(), await response.text()).toBe(200)
      return response.json()
    }
    if (options.archive) {
      const { ai, id, answer } = options.archive
      const archivePath = api + '/sessions/' + ai + '/' + id
      const archiveTarget = { session: { ai, id } }
      await submit('resumed-archive-completed', archivePrompt, archiveTarget, true)
      await expect.poll(async () => {
        const result = await page.request.get(archivePath, { headers })
        expect(result.status()).toBe(200)
        const state = await result.json()
        return { id: state.session.id, folder: state.session.folder, archived: !!state.session.archived,
          messages: state.messages.map((message: { text: string }) => message.text) }
      }, { timeout: 30_000 }).toEqual({ id, folder: options.folder, archived: false,
        messages: ['旧版归档问题', answer, archivePrompt, reply] })
      expect(requests.filter(body => body.includes(archivePrompt) && body.includes(answer))).toHaveLength(1)
      expect((await page.request.put(archivePath + '/queue/paused', { headers, data: { paused: true } })).status()).toBe(200)
      await submit(archivePending.id, archivePending.text, archiveTarget)
    }
    await submit('native-rollback-completed', prompt, { draft: { ...fresh, folder: options.folder, parent: null } }, undefined, true)
    await expect.poll(async () => (await view()).messages.map((message: { text: string }) => message.text),
      { timeout: 30_000 }).toEqual([prompt, reply])
    expect(requests.filter(body => body.includes(prompt))).toHaveLength(1)
    const response = await page.request.put(session + '/queue/paused', { headers, data: { paused: true } })
    expect(response.status(), await response.text()).toBe(200)
    await submit(pending.id, pending.text, { session: fresh })
    expect(await view()).toMatchObject({ queuePaused: true, queue: [{ ...pending, state: 'pending' }] })
    expect(requests.every(body => !body.includes(pending.text))).toBe(true)
    for (const id of plannedIds) await submit(id, id, { session: fresh })
    const plan = await page.request.post(session + '/queue/plan', { headers, data: { mode: 'immediate' } })
    expect(plan.status(), await plan.text()).toBe(202)
    await expect.poll(async () => (await view()).queuePlan?.state, { timeout: 25_000 }).toBe('applied')
    plannedSession = (await view()).queuePlan.branches[0].session.id
    const queuedComment = await page.request.post(session + '/comments/' + pending.id,
      { headers, data: { remark: '随待发消息回切的评论', tag: '回切演练' } })
    expect(queuedComment.status(), await queuedComment.text()).toBe(201)
    const memoHeaders = { Origin: origin, Authorization: 'Bearer ' + options.memoOwner.token }
    const oldMemo = api + '/sessions/' + options.memoSession.ai + '/' + options.memoSession.id + '/memos/'
    const memoEdit = await page.request.put(oldMemo + options.editedMemo, { headers: memoHeaders, data: { text: memoText } })
    expect(memoEdit.ok(), await memoEdit.text()).toBe(true)
    const memoRemoval = await page.request.delete(oldMemo + options.removedMemo, { headers: memoHeaders })
    expect(memoRemoval.ok(), await memoRemoval.text()).toBe(true)
    const memoCreation = await page.request.post(session + '/memos', { headers: memoHeaders, data: { text: freshMemoText } })
    expect(memoCreation.ok(), await memoCreation.text()).toBe(true)
    expect((await view()).memos).toEqual([])
    const oldSession = api + '/sessions/' + options.memoSession.ai + '/' + options.memoSession.id
    const togglePlan = async (path: string, enabled: boolean) => {
      const result = await page.request.put(path + '/queue/autoplan', { headers, data: { enabled } })
      expect(result.ok(), await result.text()).toBe(true)
    }
    await togglePlan(oldSession, false)
    await togglePlan(session, true)
    const ownerView = await page.request.get(oldSession, { headers: memoHeaders })
    expect(ownerView.ok(), await ownerView.text()).toBe(true)
    const oldContents = await ownerView.json()
    const legacyExcerpt = oldContents.excerpts[0]
    expect(legacyExcerpt.text).toBe('旧回答')
    const editedExcerpt = await page.request.put(oldSession + '/excerpts/' + encodeURIComponent(legacyExcerpt.messageId),
      { headers: memoHeaders, data: { text: excerptText } })
    expect(editedExcerpt.ok(), await editedExcerpt.text()).toBe(true)
    freshExcerptMessage = (await view()).messages.find((message: { role: string }) => message.role === 'assistant').id
    const newExcerpt = await page.request.put(session + '/excerpts/' + encodeURIComponent(freshExcerptMessage),
      { headers: memoHeaders, data: { text: freshExcerptText } })
    expect(newExcerpt.ok(), await newExcerpt.text()).toBe(true)
    expect((await view()).excerpts).toEqual([])
    const favorites = (base: string, id: string) => base + '/favorites/' + encodeURIComponent(id)
    const oldQuestion = oldContents.messages.find((message: { role: string }) => message.role === 'user').id
    const unstar = await page.request.delete(favorites(oldSession, legacyExcerpt.messageId), { headers })
    expect(unstar.ok(), await unstar.text()).toBe(true)
    for (const [base, id] of [[oldSession, oldQuestion], [session, freshExcerptMessage]]) {
      const star = await page.request.put(favorites(base!, id!), { headers })
      expect(star.ok(), await star.text()).toBe(true)
    }
    const oldComments = oldSession + '/comments/' + encodeURIComponent(legacyExcerpt.messageId)
    const comments = await page.request.get(oldComments, { headers })
    expect(comments.ok(), await comments.text()).toBe(true)
    const { items } = await comments.json()
    const edited = items.find((comment: { remark: string }) => comment.remark === '旧评论原文')
    const removed = items.find((comment: { remark: string }) => comment.remark === '将在新版删除的评论')
    const edit = await page.request.put(oldComments + '/' + edited.id,
      { headers, data: { remark: '新版改好的评论', tag: '回切演练' } })
    expect(edit.ok(), await edit.text()).toBe(true)
    const remove = await page.request.delete(oldComments + '/' + removed.id, { headers })
    expect(remove.ok(), await remove.text()).toBe(true)
    const categoryHeaders = { Origin: origin, Authorization: 'Bearer ' + options.admin }
    const documentPath = oldSession + '/documents'
    const removedDocument = await page.request.delete(documentPath + '?' + new URLSearchParams({ path: options.oldDocument }),
      { headers: categoryHeaders })
    expect(removedDocument.ok(), await removedDocument.text()).toBe(true)
    const addedDocument = await page.request.post(documentPath,
      { headers: categoryHeaders, data: { path: options.nextDocument, kind: 'file' } })
    expect(addedDocument.ok(), await addedDocument.text()).toBe(true)
    const categoryPath = api + '/collection/categories'
    const category = await page.request.post(categoryPath,
      { headers: categoryHeaders, data: { label: '回切演练类别', description: '由 LingNet 新建' } })
    expect(category.status(), await category.text()).toBe(201)
    createdCategory = (await category.json()).key
    const archive = await page.request.patch(categoryPath + '/verbose',
      { headers: categoryHeaders, data: { archived: true } })
    expect(archive.ok(), await archive.text()).toBe(true)
    const add = await page.request.post(session + '/comments/' + encodeURIComponent(freshExcerptMessage),
      { headers, data: { remark: '新版新增的反馈', tag: '回切验证',
        feedback: { kind: 'dislike', rating: 'down', scope: 'personal', categories: [createdCategory], comment: '详情', expected: '期望', derived: [] } } })
    expect(add.status(), await add.text()).toBe(201)

    const statusPath = api + '/runtime/migration-hold'
    expect((await page.request.get(statusPath, { headers })).status()).toBe(403)
    const status = async () => {
      const response = await page.request.get(statusPath, { headers: categoryHeaders })
      expect(response.status(), await response.text()).toBe(200)
      return response.json()
    }
    const open = await status()
    expect(open.state).toBe('open')
    const holdId = randomUUID().replaceAll('-', '')
    writeFileSync(holdMarker, holdId, { flag: 'wx' })
    const seal = { state: 'held', holdId, instance: open.instance, writes: 0 }
    await expect.poll(status).toMatchObject(seal)
    const write = await page.request.put(session + '/queue/paused', { headers, data: { paused: false } })
    expect(write.status()).toBe(503)
    expect(write.headers()['retry-after']).toBe('5')
    expect(await view()).toMatchObject({ queuePaused: true, queue: [{ ...pending, state: 'pending' }] })
    expect(await options.cli('backup', 'native', options.native, backup,
      '--runtime-hold-url', candidateOrigin + mount + '/api/runtime/migration-hold', '--runtime-hold-id', holdId))
      .toMatchObject({ mode: 'native', sourceRuntimeInstance: seal.instance })
    expect(await status()).toMatchObject(seal)
  } finally {
    await page.goto('about:blank').catch(() => {})
    if (runner.connected) runner.send('shutdown')
    const guard = setTimeout(() => runner.kill(), 6000).unref()
    const closed = new Promise<void>(resolve => provider.close(() => resolve()))
    provider.closeAllConnections()
    try { await Promise.all([closed, exited]) } finally { clearTimeout(guard) }
  }

  const selection = join(scratch, 'rollback-selection.json')
  const bundle = join(scratch, 'legacy-rollback.json')
  writeFileSync(selection, JSON.stringify({ allWebChanges: true, nativeContinuity: true }))
  const resumed = Number(!!options.archive)
  expect(await options.cli('export-legacy-web-rollback', options.acl, options.batch, backup, selection, bundle, '--source-stopped'))
    .toMatchObject({ allWebChanges: true, sessions: 2 + resumed, completed: 1 + resumed, queued: 2 + resumed, retired: 4, memoChanges: 3, excerptChanges: 2,
      favoriteChanges: 3, commentChanges: 3, queueCommentChanges: 1, feedbackCategoryChanges: 2, documentChanges: 2, autoPlanChanges: 2 })
  if (options.archive) {
    const baseline = JSON.parse(readFileSync(join(options.batch, 'legacy-history.json'), 'utf8')).sessions
      .find((row: { source: { id: string } }) => row.source.id === options.archive?.id)
    expect(baseline?.prefixToolSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.parse(readFileSync(bundle, 'utf8')).sessions.find((row: { id: string }) => row.id === options.archive?.id))
      .toMatchObject({ prefixToolSha256: baseline.prefixToolSha256 })
  }
  const profiles = join(scratch, 'rollback-runner-dirs.json')
  const manifest = join(scratch, 'rollback-native-manifest.json')
  const oldHome = join(scratch, 'legacy-runner-home', '.codex')
  writeFileSync(profiles, JSON.stringify({ codex: oldHome }))
  const stage = () => execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-web-native-rollback',
    backup, bundle, profiles, manifest, '--source-stopped', '--acl', options.acl], {
    windowsHide: true, timeout: 30_000, env: { ...process.env, LINGNET_CODEX_HOME: home },
  })
  expect(JSON.parse((await stage()).stdout)).toMatchObject({ sessions: 1 + resumed, threads: 1 + resumed })
  await stage()
  const rollback = (payload: string) => execute(options.legacyPython,
    ['-m', 'lingnet.web_session_rollback', '--data-dir', options.legacyData, '--target-stopped', '--native-manifest', manifest, payload], {
      windowsHide: true, timeout: 30_000, env: { ...process.env, PYTHONPATH: options.legacyRoot, PYTHONUTF8: '1', CODEX_HOME: oldHome },
    })
  const changed = join(scratch, 'modified-rollback-bundle.json')
  writeFileSync(changed, readFileSync(bundle, 'utf8') + '\n')
  await expect(rollback(changed)).rejects.toThrow(/manifest does not match the rollback bundle/)
  for (const alreadyApplied of [false, true]) {
    const { stdout } = await rollback(bundle)
    expect(JSON.parse(stdout)).toMatchObject({ sessions: 2 + resumed, completed: 1 + resumed, queued: 2 + resumed, retired: 4, memoChanges: 3,
      excerptChanges: 2, favoriteChanges: 3, commentChanges: 3, queueCommentChanges: 1, feedbackCategoryChanges: 2, documentChanges: 2,
      autoPlanChanges: 2, alreadyApplied })
  }
  await options.restoreLegacy()
  if (options.archive) {
    const { ai, id, answer, toolOutput } = options.archive
    const legacyPath = '/chat/' + ai + '/sessions/' + id
    const history = await options.legacyGet(legacyPath + '/messages')
    expect(history.items.filter(({ kind }: { kind: string }) => kind === 'user' || kind === 'text')
      .map(({ text }: { text: string }) => text)).toEqual(['旧版归档问题', answer, archivePrompt, reply])
    const result = history.items.find(({ kind }: { kind: string }) => kind === 'tool_result')
    expect(result).toMatchObject({ tool_use_id: 'archive-tool', is_error: true,
      truncated: [...toolOutput].length, index: expect.any(Number) })
    expect(await options.legacyGet(legacyPath + '/items/' + result.index)).toMatchObject({ content: toolOutput })
    expect(await options.legacyGet('/outbox/' + ai + '/' + id)).toMatchObject({ paused: true,
      items: [{ ...archivePending, state: 'pending' }] })
    expect((await options.legacyGet('/sessions')).web).toEqual(expect.arrayContaining([
      expect.objectContaining({ ai, id, folder: options.folder }),
    ]))
  }
  expect(await options.legacyGet('/chat/' + options.memoSession.ai + '/sessions/' + options.memoSession.id + '/documents')).toEqual([
    { path: options.nextDocument, kind: 'file', name: '新引用.txt' },
  ])
  const history = await options.legacyGet('/chat/' + fresh.ai + '/sessions/' + fresh.id + '/messages')
  expect(history.items.map(({ kind, text }: { kind: string; text: string }) => ({ kind, text })))
    .toEqual([{ kind: 'user', text: prompt }, { kind: 'text', text: reply }])
  expect(history.items[0].files).toMatchObject([{ name: rollbackTextFile.name, size: rollbackTextFile.bytes.length }])
  expect(await options.legacyGet('/outbox/' + fresh.ai + '/' + fresh.id)).toMatchObject({
    paused: true, autoplan: true, items: [{ id: pending.id, text: pending.text, state: 'pending',
      comments: [{ remark: '随待发消息回切的评论', tag: '回切演练' }] }],
  })
  expect(await options.legacyGet('/outbox/' + fresh.ai + '/' + plannedSession)).toMatchObject({
    paused: true, items: [{ id: expect.stringMatching(/^branch-/), text: plannedTask, state: 'pending' }],
  })
  expect(await options.legacyGet('/outbox/' + options.memoSession.ai + '/' + options.memoSession.id))
    .toMatchObject({ paused: true, autoplan: false, items: [{ id: 'legacy-acl-pending', state: 'pending' }] })
  expect(await options.legacyMemos(options.memoSession.id)).toEqual([{ id: options.editedMemo, text: memoText }])
  expect(await options.legacyMemos(fresh.id)).toMatchObject([{ text: freshMemoText }])
  expect(await options.legacyGet('/chat/' + fresh.ai + '/sessions/' + fresh.id + '/memos')).toEqual([])
  expect(await options.legacyExcerpts(options.memoSession.id)).toMatchObject([
    { message_id: options.excerptMessage, text: excerptText, role: 'assistant' },
  ])
  expect(await options.legacyExcerpts(fresh.id)).toMatchObject([
    { message_id: freshExcerptMessage, text: freshExcerptText, role: 'assistant' },
  ])
  expect(await options.legacyGet('/chat/' + fresh.ai + '/sessions/' + fresh.id + '/excerpts')).toEqual([])
  expect(await options.legacyGet('/favorites?ai=codex&session_id=' + options.memoSession.id)).toEqual([options.legacyQuestion])
  expect(await options.legacyGet('/favorites?ai=codex&session_id=' + fresh.id)).toEqual([freshExcerptMessage])
  const favoriteItems = (await options.legacyGet('/collection?kind=favorite')).items
  expect(favoriteItems.find((item: { session_id: string }) => item.session_id === options.memoSession.id))
    .toMatchObject({ snapshot: { text: '旧问题', answer: '旧回答', answer_mid: options.excerptMessage } })
  expect(favoriteItems.find((item: { session_id: string }) => item.session_id === fresh.id))
    .toMatchObject({ snapshot: { text: reply, prompt } })
  expect(await options.legacyGet('/feedback/' + options.editedComment)).toMatchObject({
    message_id: options.excerptMessage, remark: '新版改好的评论', tag: '回切演练', snapshot: { text: '旧回答' },
  })
  const feedback = (await options.legacyGet('/feedback?ai=codex')).items
  expect(await options.legacyGet('/feedback/categories')).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: createdCategory, label: '回切演练类别', description: '由 LingNet 新建', archived: false }),
    expect.objectContaining({ key: 'verbose', archived: true }),
  ]))
  expect(feedback.some((item: { id: string }) => item.id === options.removedComment)).toBe(false)
  expect(feedback.find((item: { session_id: string }) => item.session_id === fresh.id)).toMatchObject({
    message_id: freshExcerptMessage, remark: '新版新增的反馈', author: expect.any(String),
    comment_type: 'dislike', rating: 'down', feedback_scope: 'personal', categories: [createdCategory], snapshot: { text: reply, prompt },
  })
}
