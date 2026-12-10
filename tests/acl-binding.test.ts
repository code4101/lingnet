import assert from 'node:assert/strict'
import test from 'node:test'
import { aclBinding, hostIssuerOrigins } from '../server/acl-binding.ts'

const verifier = 'http://127.0.0.1:4100/verify'

test('host issuer origins keep the CodeYun and CodeHub defaults', () => {
  assert.deepEqual(hostIssuerOrigins({}), {
    codeyun: 'https://code4101.com',
    codehub: 'https://data.code4101.com',
  })
})

test('host issuer origins extend and override configured hosts', () => {
  const origins = hostIssuerOrigins({
    LINGNET_HOST_ISSUER_ORIGINS: JSON.stringify({
      acme: 'https://acme.example',
      codeyun: 'https://staging.code4101.com',
    }),
  })
  assert.equal(origins.acme, 'https://acme.example')
  assert.equal(origins.codeyun, 'https://staging.code4101.com')
  assert.equal(origins.codehub, 'https://data.code4101.com')
})

test('host issuer origins reject malformed configuration', () => {
  assert.throws(() => hostIssuerOrigins({ LINGNET_HOST_ISSUER_ORIGINS: '{' }), /JSON 对象/)
  assert.throws(() => hostIssuerOrigins({ LINGNET_HOST_ISSUER_ORIGINS: '[]' }), /JSON 对象/)
  assert.throws(() => hostIssuerOrigins({ LINGNET_HOST_ISSUER_ORIGINS: JSON.stringify({ Acme: 'https://acme.example' }) }),
    /宿主标识或生产 Origin 无效/)
  assert.throws(() => hostIssuerOrigins({ LINGNET_HOST_ISSUER_ORIGINS: JSON.stringify({ acme: 'https://acme.example/' }) }),
    /精确 Origin/)
  assert.throws(() => hostIssuerOrigins({ LINGNET_HOST_ISSUER_ORIGINS: JSON.stringify({ acme: 'ftp://acme.example' }) }),
    /精确 Origin/)
})

test('acl binding accepts a configured host with its production origin', () => {
  const origins = { acme: 'https://acme.example' }
  assert.deepEqual(aclBinding({ issuer: 'acme', verifier, origin: 'https://acme.example' }, origins), {
    issuer: 'acme', verifier, origin: 'https://acme.example',
  })
  assert.deepEqual(aclBinding({ issuer: 'acme', verifier, origin: 'http://127.0.0.1:5191' }, origins), {
    issuer: 'acme', verifier, origin: 'http://127.0.0.1:5191',
  })
})

test('acl binding rejects hosts without a configured production origin', () => {
  assert.throws(() => aclBinding({ issuer: 'acme', verifier, origin: 'https://acme.example' }, {}),
    /目标宿主未配置生产 Origin/)
  assert.throws(() => aclBinding({ issuer: 'other', verifier, origin: 'https://acme.example' }, { acme: 'https://acme.example' }),
    /目标宿主未配置生产 Origin/)
})

test('acl binding rejects an origin that differs from the configured host', () => {
  assert.throws(() => aclBinding({ issuer: 'acme', verifier, origin: 'https://elsewhere.example' },
    { acme: 'https://acme.example' }), /精确 Origin/)
  assert.throws(() => aclBinding({ issuer: 'codeyun', verifier, origin: 'https://acme.example' },
    { codeyun: 'https://code4101.com' }), /精确 Origin/)
})
