import assert from 'node:assert/strict'
import test from 'node:test'
import { hostModeConfig } from '../server/host-mode-config.ts'

const rehearsalEnv = {
  LINGNET_ACL_REHEARSAL_ISSUER: 'codeyun',
  LINGNET_HOST_VERIFY_URL: 'http://127.0.0.1:4100/verify',
  LINGNET_HOST_ORIGIN: 'https://code4101.com',
}

test('host mode config has no takeover or rehearsal by default', () => {
  assert.deepEqual(hostModeConfig({}), {
    hostedTakeover: false, hostURL: undefined, hostOrigin: undefined, rehearsal: undefined,
  })
})

test('host mode config requires an isolated rehearsal mode for a candidate binding', () => {
  assert.throws(() => hostModeConfig(rehearsalEnv), /权限候选须在隔离预演模式中打开/)
  const config = hostModeConfig({ ...rehearsalEnv, LINGNET_RECOVERY: '1' })
  assert.deepEqual(config.rehearsal, {
    issuer: 'codeyun', verifier: 'http://127.0.0.1:4100/verify', origin: 'https://code4101.com',
  })
  assert.equal(config.hostedTakeover, false)
})

test('host mode config accepts another host issuer with its production origin', () => {
  const config = hostModeConfig({
    LINGNET_ACL_REHEARSAL_ISSUER: 'acme',
    LINGNET_HOST_VERIFY_URL: 'http://127.0.0.1:4100/verify',
    LINGNET_HOST_ORIGIN: 'https://acme.example',
    LINGNET_HOST_ISSUER_ORIGINS: JSON.stringify({ acme: 'https://acme.example' }),
    LINGNET_RECOVERY: '1',
  })
  assert.deepEqual(config.rehearsal, {
    issuer: 'acme', verifier: 'http://127.0.0.1:4100/verify', origin: 'https://acme.example',
  })
  assert.throws(() => hostModeConfig({ LINGNET_HOST_ISSUER_ORIGINS: '{' }), /JSON 对象/)
})

test('host mode config requires its own workspace for write rehearsal and native takeover', () => {
  assert.throws(() => hostModeConfig({ LINGNET_LEGACY_WRITE_REHEARSAL: '1' }),
    /写入演练要求独立的宿主权限候选目录/)
  assert.throws(() => hostModeConfig({ ...rehearsalEnv, LINGNET_LEGACY_HOSTED_TAKEOVER: '1', LINGNET_NATIVE: '1' }),
    /宿主原生接管要求独立的已封存工作区和匹配的宿主身份/)
  const config = hostModeConfig({
    ...rehearsalEnv, LINGNET_LEGACY_HOSTED_TAKEOVER: '1', LINGNET_NATIVE: '1', LINGNET_DATA_DIR: '/tmp/lingnet-takeover',
  })
  assert.equal(config.hostedTakeover, true)
  assert.equal(config.hostURL, 'http://127.0.0.1:4100/verify')
  assert.equal(config.hostOrigin, 'https://code4101.com')
})
