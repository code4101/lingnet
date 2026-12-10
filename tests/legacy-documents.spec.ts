import { expect, test } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, request as toRuntime } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { stageLegacyBatch, verifiedLegacyBatch } from '../server/legacy-stage.ts'
import { verifyLegacyAcl } from '../server/legacy-acl.ts'
import { listening } from './peer-fixture.ts'

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT

test('hosted migration keeps file references and full personal cards private to mapped accounts', async ({ page, context }) => {
  test.skip(!python || !legacyRoot, 'requires the real legacy Python API fixture')
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-doc-migration-'))
  const root = realpathSync(scratch.path)
  const source = join(root, 'source')
  const candidate = join(root, 'acl')
  const legacyData = join(root, 'legacy-state')
  const share = join(root, 'share')
  const report = join(share, '迁移核验.txt')
  const hidden = join(share, '另一个账号.txt')
  const token = 'lna_document-migration-fixture'
  const reference = { ai: 'codex', id: '11111111-2222-3333-4444-555555555555' } as const
  const legacy = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve-history'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacyRoot, PYTHONUTF8: '1', LINGNET_FIXTURE_ADMIN_TOKEN: token,
      LINGNET_FIXTURE_DOCUMENT_USERS: '1', LINGNET_FIXTURE_TASK_DATA: legacyData },
  })
  const legacyExited = once(legacy, 'close')
  let runtimeOrigin: string | undefined
  const host = createServer((req, res) => {
    if (req.url !== '/identity') {
      if (!runtimeOrigin) return res.writeHead(503).end()
      const target = new URL(req.url!, runtimeOrigin)
      const upstream = toRuntime(target, { method: req.method, headers: { ...req.headers, host: target.host } }, response => {
        res.writeHead(response.statusCode!, response.headers)
        response.pipe(res)
      })
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end() })
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
      return
    }
    const id = req.headers.cookie?.match(/(?:^|; )account=([^;]+)/)?.[1]
    if (!id || !['target-a', 'target-b', 'member'].includes(id)) return res.writeHead(401).end()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: id !== 'member', issuer: 'codeyun' }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  let stopPreview: (() => Promise<void>) | undefined
  try {
    mkdirSync(share)
    writeFileSync(report, 'confined migration fixture')
    writeFileSync(hidden, 'different owner data')
    const sourceOrigin = await listening(legacy)
    const callLegacy = (owner: string, route: string, method: string, body?: unknown) =>
      fetch(sourceOrigin + '/api/lingnet/admin' + route, { method, headers: {
        Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json',
      }, body: body === undefined ? undefined : JSON.stringify(body) })
    const sessionRoute = `/chat/codex/sessions/${reference.id}`
    const older = '普通账号旧备忘'
    const latest = '普通账号新备忘'
    const excerpt = '需要完整迁入的摘录。'.repeat(36) + '正文末尾'
    const created = await callLegacy('legacy-doc-admin-a', '/sessions/folders', 'POST', { name: '共享迁移测试' })
    expect(created.ok).toBe(true)
    const { id: folder } = await created.json()
    expect((await callLegacy('legacy-doc-admin-a', `/sessions/codex/${reference.id}/move`, 'POST', { folder })).ok).toBe(true)
    expect((await callLegacy('legacy-doc-admin-a', `/sessions/folders/${folder}/permissions`, 'PUT', {
      manage: ['legacy-doc-admin-a'], edit: [], read: ['legacy-doc-member'],
    })).ok).toBe(true)
    expect((await callLegacy('legacy-doc-admin-a', sessionRoute + '/settings', 'PUT', { permission_mode: 'read-only' })).ok).toBe(true)
    for (const text of [older, latest]) {
      expect((await callLegacy('legacy-doc-member', sessionRoute + '/memos', 'POST', { text })).status).toBe(201)
    }
    expect((await callLegacy('legacy-doc-admin-a', sessionRoute + '/memos', 'POST', { text: '管理员自己的备忘' })).status).toBe(201)
    expect((await callLegacy('legacy-doc-member', sessionRoute + '/excerpts/fixture-answer', 'PUT')).ok).toBe(true)
    expect((await callLegacy('legacy-doc-member', sessionRoute + '/excerpts/fixture-answer/text', 'PUT', { text: excerpt })).ok).toBe(true)
    const legacyDocuments = sourceOrigin + `/api/lingnet/admin/chat/codex/sessions/${reference.id}/documents`
    for (const [owner, file] of [['legacy-doc-admin-a', report], ['legacy-doc-admin-b', hidden]]) {
      expect((await fetch(legacyDocuments, { method: 'POST', headers: {
        Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json',
      }, body: JSON.stringify({ path: file, kind: 'file' }) })).status).toBe(200)
    }
    expect((await fetch(sourceOrigin + `/api/lingnet/admin/outbox/codex/${reference.id}/paused`, {
      method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })).status).toBe(200)
    expect((await callLegacy(token, `/outbox/codex/${reference.id}/autoplan`, 'PUT', {
      on: true, model: 'fixture-planner', effort: 'medium',
    })).status).toBe(200)
    await stageLegacyBatch(sourceOrigin, token, [reference], source, { includeOutbox: true })
    const batch = await verifiedLegacyBatch(source, join(source, 'preview.sqlite'))
    const address = host.address()
    if (!address || typeof address === 'string') throw new Error('缺少宿主账号夹具')
    const origin = 'http://127.0.0.1:' + address.port
    const target = { issuer: 'codeyun', origin, verifier: origin + '/identity' }
    const plan = { target, accounts: [{ source: 'legacy-doc-admin-a', target: 'target-a' }, { source: 'legacy-doc-admin-b', target: 'target-b' },
      { source: 'legacy-doc-member', target: 'member' }],
      superuserOnly: batch.folders.filter(row => !row.acl).map(row => row.source.id),
      privateDocuments: [
        { source: 'legacy-doc-admin-a', tokenEnv: 'LINGNET_LEGACY_DOCUMENT_TOKEN_A', sessions: [reference] },
        { source: 'legacy-doc-admin-b', tokenEnv: 'LINGNET_LEGACY_DOCUMENT_TOKEN_B', sessions: [reference] },
      ],
      privateCards: [
        { source: 'legacy-doc-admin-a', tokenEnv: 'LINGNET_LEGACY_CARD_TOKEN_A', sessions: [reference] },
        { source: 'legacy-doc-member', tokenEnv: 'LINGNET_LEGACY_CARD_TOKEN_MEMBER', sessions: [reference] },
      ] }
    const mapping = join(root, 'mapping.json')
    writeFileSync(mapping, JSON.stringify(plan))
    const execute = promisify(execFile)
    const stage = await execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-acl', source, mapping, join(root, 'acl-http')], {
      windowsHide: true, timeout: 25_000, env: { ...process.env, LINGNET_LEGACY_URL: sourceOrigin,
        LINGNET_LEGACY_DOCUMENT_TOKEN_A: 'legacy-doc-admin-a', LINGNET_LEGACY_DOCUMENT_TOKEN_B: 'legacy-doc-admin-b',
        LINGNET_LEGACY_CARD_TOKEN_A: 'legacy-doc-admin-a', LINGNET_LEGACY_CARD_TOKEN_MEMBER: 'legacy-doc-member' },
    })
    const counts = { privateDocuments: 2, privateCards: { memos: 3, excerpts: 1 } }
    expect(JSON.parse(stage.stdout)).toMatchObject({ ...counts, accounts: 3 })
    writeFileSync(mapping, JSON.stringify({ ...plan, privateCards: plan.privateCards.map(({ source, sessions }) => ({ source, sessions })) }))
    const fromSnapshot = await execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-acl', source, mapping, candidate,
      '--cards-python', python!, '--cards-data', legacyData], {
      windowsHide: true, timeout: 25_000, env: { ...process.env, LINGNET_LEGACY_URL: sourceOrigin, LINGNET_LEGACY_TOKEN: token,
        LINGNET_LEGACY_DOCUMENT_TOKEN_A: 'legacy-doc-admin-a', LINGNET_LEGACY_DOCUMENT_TOKEN_B: 'legacy-doc-admin-b' },
    })
    expect(JSON.parse(fromSnapshot.stdout)).toMatchObject(counts)
    expect(await verifyLegacyAcl(candidate)).toMatchObject(counts)
    const manifest = readFileSync(join(candidate, 'legacy-acl.json'), 'utf8')
    expect(JSON.parse(manifest).privateCardSourceSha256).toMatch(/^[a-f\d]{64}$/)
    writeFileSync(join(candidate, 'legacy-acl.json'), JSON.stringify({
      ...JSON.parse(manifest), privateCardSourceSha256: '0'.repeat(64),
    }))
    await expect(verifyLegacyAcl(candidate)).rejects.toThrow(/来源摘要与数据库不一致/)
    writeFileSync(join(candidate, 'legacy-acl.json'), manifest)
    expect(manifest).not.toContain('迁移核验.txt')
    expect(manifest).not.toContain(latest)
    const runtime = spawn(process.execPath, ['server/main.ts'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
      env: { ...process.env, LINGNET_RECOVERY: '1', LINGNET_NATIVE: '0', LINGNET_LEGACY_URL: '', LINGNET_LEGACY_WRITE_REHEARSAL: '0',
        LINGNET_PORT: '0', LINGNET_IN_MEMORY: '0', LINGNET_DATA_DIR: candidate, LINGNET_MOUNT_PATH: '',
        LINGNET_ACL_REHEARSAL_ISSUER: target.issuer, LINGNET_HOST_VERIFY_URL: target.verifier,
        LINGNET_HOST_ORIGIN: origin, LINGNET_DOCUMENT_ROOTS: JSON.stringify([share]) },
    })
    const exited = once(runtime, 'close')
    stopPreview = async () => { runtime.kill(); await exited }
    runtimeOrigin = await listening(runtime)
    const base = origin
    const path = `/api/sessions/codex/${reference.id}/documents`
    const request = (owner: string, route: string, method = 'GET') => fetch(base + route, { method, headers: { Cookie: 'account=' + owner } })
    expect(await (await request('target-b', path)).json()).toEqual([{ path: hidden, name: '另一个账号.txt', kind: 'file' }])
    expect((await request('member', path)).status).toBe(403)
    expect((await request('target-a', path, 'POST')).status).toBe(405)
    const download = path + '/download?' + new URLSearchParams({ path: report })
    expect((await request('target-b', download)).status).toBe(404)
    const readCards = async (owner: string) => (await request(owner, `/api/sessions/codex/${reference.id}`)).json()
    const member = await readCards('member')
    expect(member.session.legacyPermissionMode).toBe('read-only')
    expect(member.queueAutoPlan).toBe(true)
    expect(member.memos.map((memo: { text: string }) => memo.text)).toEqual([latest, older])
    expect(member.excerpts).toHaveLength(1)
    expect(member.excerpts[0].text).toBe(excerpt)
    expect(member.messages.some((message: { id: string }) => message.id === member.excerpts[0].messageId)).toBe(true)
    expect((await readCards('target-a')).memos).toMatchObject([{ text: '管理员自己的备忘' }])
    expect((await readCards('target-b')).memos).toEqual([])
    expect((await readCards('target-a')).excerpts).toEqual([])
    await context.addCookies([{ name: 'account', value: 'target-a', url: base }])
    await page.goto(base + `/#sessions/codex/${reference.id}`)
    await expect(page.getByText(/运行权限 只读/)).toBeVisible()
    await page.getByRole('button', { name: '会话文件', exact: true }).click()
    const panel = page.getByRole('complementary', { name: '会话文件' })
    const link = panel.getByRole('link', { name: '迁移核验.txt' })
    await expect(link).toBeVisible()
    await expect(panel.getByRole('link', { name: '另一个账号.txt' })).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '添加文件' })).toHaveCount(0)
    const result = await page.request.get(new URL((await link.getAttribute('href'))!, base).href)
    expect(await result.text()).toBe('confined migration fixture')
    await context.addCookies([{ name: 'account', value: 'member', url: base }])
    await page.reload()
    await page.getByRole('button', { name: '备忘', exact: true }).click()
    await expect(page.getByRole('complementary', { name: '备忘', exact: true }).locator('article')).toHaveText([latest, older])
    await page.getByRole('button', { name: '会话摘录', exact: true }).click()
    await expect(page.getByText(excerpt, { exact: true })).toBeVisible()
  } finally {
    await stopPreview?.()
    legacy.stdin.end()
    const watchdog = setTimeout(() => legacy.kill(), 4000).unref()
    await legacyExited
    clearTimeout(watchdog)
    host.closeAllConnections()
    await new Promise<void>(resolve => host.close(() => resolve()))
    scratch.remove()
  }
})
