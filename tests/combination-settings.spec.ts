import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'

test('combination settings apply to waiting work, persist and require host admin', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-combination-editor-'))
  const root = scratch.path
  const log = join(root, 'runs.jsonl')
  const basePolicy = { 'fixture-fast': ['default'], 'fixture-other': ['backup'] }
  const env = {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '', LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0',
    LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root, LINGNET_QUOTA_URL: '', LINGNET_COMBINATION_FILE: '',
    LINGNET_CODEX_HOME: join(root, 'primary'), LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_MODELS: '', LINGNET_CODEX_DISCOVER: '0',
    LINGNET_CODEX_COMBINATION: JSON.stringify(basePolicy), LINGNET_CODEX_ENV_MODEL_TEST_LOG: log,
    LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用供应"}]',
    LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(root, 'backup'), LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'fixture-fast',
    LINGNET_CODEX_SUPPLIER_BACKUP_MODELS: 'fixture-other', LINGNET_CODEX_SUPPLIER_BACKUP_ENV_MODEL_TEST_LOG: log,
    LINGNET_CODEX_SUPPLIER_BACKUP_ENV_SUPPLIER_TEST_PROFILE: 'backup',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  }
  const identity = createServer((request, response) => {
    const id = request.headers.authorization?.replace(/^Bearer /, '')
    if (id !== 'admin' && id !== 'member') return response.writeHead(401).end()
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: id === 'admin' }))
  })
  identity.listen(0, '127.0.0.1')
  await once(identity, 'listening')
  const address = identity.address()
  if (!address || typeof address === 'string') throw new Error('宿主核验夹具未启动')
  let shutdown: (() => Promise<void>) | undefined
  async function start(verifyUrl = '', dataDir = root) {
    const service = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...env, LINGNET_HOST_VERIFY_URL: verifyUrl, LINGNET_DATA_DIR: dataDir } })
    const stopped = once(service, 'close')
    shutdown = async () => {
      service.kill()
      await stopped
    }
    return listening(service)
  }
  try {
    const origin = await start()
    const api = createClient(origin + '/api')
    const initial = await api.combinationSettings('codex')
    expect(initial.policy).toEqual({ model: 'fixture-fast', routes: basePolicy })
    const target = { ai: 'codex', id: 'managed-combination' } as const
    await api.send({ id: 'waiting-for-edit', target: { draft: { ...target, folder: 'default', parent: null } },
      supplier: '@combination', text: '模拟供应额度后调整路由', files: [] })
    await expect.poll(async () => (await api.conversation(target)).queue[0]?.modelBlocked).toBe('quota')

    await page.goto(origin)
    await page.getByRole('button', { name: '组合供应设置' }).click()
    const editor = page.getByRole('dialog', { name: '组合供应设置' })
    await editor.getByLabel('添加供应').selectOption('backup')
    await editor.getByLabel('第 1 顺位').selectOption('backup')
    await expect(editor.getByLabel('第 2 顺位')).toHaveValue('default')
    await editor.getByLabel('组合默认模型').selectOption('fixture-other')
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor.getByRole('status')).toHaveText('已保存')
    const changed = await api.combinationSettings('codex')
    expect(changed.policy).toEqual({ model: 'fixture-other',
      routes: { ...basePolicy, 'fixture-fast': ['backup', 'default'] } })
    await expect(api.saveCombinationSettings('codex', initial.revision, initial.policy)).rejects.toMatchObject({ status: 409 })
    await expect(api.saveCombinationSettings('codex', changed.revision, {
      ...changed.policy, routes: { ...changed.policy.routes, 'fixture-other': ['default'] },
    })).rejects.toMatchObject({ status: 400 })
    expect((await api.combinationSettings('codex')).revision).toBe(changed.revision)
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(0)
    const attempts = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(attempts.map(attempt => [attempt.model, attempt.supplier])).toEqual([
      ['fixture-fast', undefined], ['fixture-fast', 'backup'],
    ])

    await editor.getByRole('button', { name: '导出搭配' }).click()
    await expect(editor.getByText('已导出本机搭配')).toBeVisible()
    await editor.getByLabel('选择搭配文件').setInputFiles({ name: 'combinations.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ format: 'lingnet.combinations.v1', exportedAt: new Date().toISOString(),
        policies: { codex: changed.policy } })) })
    await expect(editor.getByText('已导入 Codex')).toBeVisible()

    await shutdown!()
    const restarted = await start()
    const restartedApi = createClient(restarted + '/api')
    expect(await restartedApi.combinationSettings('codex')).toEqual(changed)

    const exported = JSON.parse(await (await restartedApi.exportCombinations()).text())
    expect(exported.format).toBe('lingnet.combinations.v1')
    expect(exported.policies.codex).toEqual(changed.policy)
    const importedPolicy = { ...changed.policy, model: 'fixture-other', routes: { 'fixture-other': ['backup'] } }
    expect(await restartedApi.importCombinations({ ...exported, policies: { codex: importedPolicy } }))
      .toEqual({ imported: ['codex'], skipped: [] })
    expect((await restartedApi.combinationSettings('codex')).policy).toEqual(importedPolicy)
    expect((await restartedApi.importCombinations({ ...exported, policies: { codex: {
      model: 'fixture-fast', routes: { 'fixture-fast': ['missing'] },
    } } })).skipped).toEqual([{ ai: 'codex', reason: 'CODEX 组合供应含无效模型或供应' }])
    await expect(restartedApi.importCombinations({ format: 'other', policies: {} })).rejects.toMatchObject({ status: 400 })
    await shutdown!()
    const hosted = await start('http://127.0.0.1:' + address.port + '/identity', join(root, 'hosted'))
    const path = hosted + '/api/combination-settings/codex'
    const headers = (id: string) => ({ Authorization: 'Bearer ' + id, 'Content-Type': 'application/json' })
    const read = (id: string) => fetch(path, { headers: headers(id) })
    const save = (id: string) => fetch(path, { method: 'PUT', headers: headers(id),
      body: JSON.stringify({ revision: initial.revision, policy: changed.policy }) })
    expect((await fetch(path)).status).toBe(401)
    expect((await read('member')).status).toBe(403)
    expect((await save('member')).status).toBe(403)
    const accepted = await save('admin')
    expect(accepted.status).toBe(200)
    expect(await (await read('admin')).json()).toEqual(changed)
  } finally {
    await shutdown?.()
    identity.closeAllConnections()
    await new Promise<void>(done => identity.close(() => done()))
  }
})
