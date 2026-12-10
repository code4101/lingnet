import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { captureLegacyDocuments, documentCapturePlan } from '../server/legacy-documents.ts'

test('private reference migration rejects the wrong origin, identity, session and changing references', async () => {
  const session = { ai: 'codex', id: 'migration-proof' } as const
  const plan = documentCapturePlan([{ source: 'admin-a', tokenEnv: 'LINGNET_LEGACY_DOCUMENT_TOKEN_A', sessions: [session] }],
    new Map([['admin-a', 'target-a']]))
  let viewer: unknown = { id: 'admin-a', superuser: true }
  let swapped = false
  let reads = 0
  const item = { path: '/old-node/project/已缺失.md', name: '已缺失.md', kind: 'file' }
  const requests: string[] = []
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET')
    assert.equal(req.headers.authorization, 'Bearer legacy-admin-a')
    requests.push(req.url!)
    const result = req.url?.endsWith('/sessions') ? { viewer } :
      [swapped && ++reads > 1 ? { ...item, name: '改动.md' } : item]
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const origin = 'http://127.0.0.1:' + address.port
    const env = { LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_DOCUMENT_TOKEN_A: 'legacy-admin-a' }
    await assert.rejects(captureLegacyDocuments(plan, [session], undefined, env), /所绑定/)
    await assert.rejects(captureLegacyDocuments(plan, [{ ...session, id: 'another' }], origin, env), /不在候选/)
    assert.equal(requests.length, 0)
    for (const wrong of [null, { id: 'admin-b', superuser: true }, { id: 'admin-a', superuser: false }]) {
      viewer = wrong
      await assert.rejects(captureLegacyDocuments(plan, [session], origin, env), /管理员映射不符/)
      assert.match(requests.at(-1)!, /\/sessions$/)
    }
    viewer = { id: 'admin-a', superuser: true }
    swapped = true
    await assert.rejects(captureLegacyDocuments(plan, [session], origin, env), /迁移期间变化/)
    swapped = false
    assert.deepEqual(await captureLegacyDocuments(plan, [session], origin, env), [{ session, owner: 'target-a', items: [item] }])
    assert.ok(requests.every(path => path.endsWith('/sessions') || path.endsWith('/documents')))
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
