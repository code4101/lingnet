import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { HostIdentityVerifier } from '../server/host-identity.ts'

test('host verifier reads preview accounts with the caller credentials', async () => {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/identity/accounts') {
      response.end(JSON.stringify({ issuer: 'codeyun', accounts: [
        { id: '7', name: '游客', superuser: false },
        { id: 'bad', name: '', superuser: false },
      ] }))
      return
    }
    if (request.url === '/identity/accounts/7') {
      response.end(JSON.stringify({ issuer: 'codeyun', id: '7', name: '游客', exists: true, active: true, superuser: false }))
      return
    }
    response.statusCode = 404
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试服务没有端口')
  try {
    const verifier = new HostIdentityVerifier(`http://127.0.0.1:${address.port}/identity`, 'codeyun')
    const headers = { authorization: 'Bearer test' }
    assert.deepEqual(await verifier.accounts(headers), [{ id: '7', name: '游客', superuser: false }])
    assert.deepEqual(await verifier.account('7', headers), { id: '7', name: '游客', superuser: false })
    assert.equal(await verifier.account('8', headers), undefined)
    assert.deepEqual(await verifier.accounts({}), [])
  } finally {
    await new Promise<void>(done => server.close(() => done()))
  }
})
