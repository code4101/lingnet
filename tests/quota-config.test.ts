import assert from 'node:assert/strict'
import test from 'node:test'
import { quotaConfig, type QuotaConfigHost } from '../server/quota-config.ts'

const host: QuotaConfigHost = {
  native: true,
  persistent: true,
  legacyResource: (ai, supplier) => ai + ':' + (supplier ?? '-'),
}

test('quota config is empty by default', () => {
  assert.deepEqual(quotaConfig({}, host), {
    url: undefined, token: '', mapping: '{}', pollMs: 30_000, managedQuota: undefined,
  })
})

test('quota config parses the endpoint, credentials, mapping and poll interval', () => {
  const config = quotaConfig({
    LINGNET_QUOTA_URL: 'http://127.0.0.1:9000/quota/{resource}',
    LINGNET_QUOTA_TOKEN: 'secret',
    LINGNET_QUOTA_MAPPING: '{"codex":"primary"}',
    LINGNET_QUOTA_POLL_MS: '5000',
  }, host)
  assert.equal(config.url, 'http://127.0.0.1:9000/quota/{resource}')
  assert.equal(config.token, 'secret')
  assert.equal(config.mapping, '{"codex":"primary"}')
  assert.equal(config.pollMs, 5000)
})

test('quota config only validates the poll interval when a native quota client is created', () => {
  const invalid = { LINGNET_QUOTA_POLL_MS: 'abc' }
  assert.equal(quotaConfig(invalid, host).pollMs, 30_000)
  assert.equal(quotaConfig({ ...invalid, LINGNET_QUOTA_URL: 'http://127.0.0.1:9000/{resource}' }, { ...host, native: false }).pollMs, 30_000)
  const url = { LINGNET_QUOTA_URL: 'http://127.0.0.1:9000/{resource}' }
  assert.throws(() => quotaConfig({ ...url, LINGNET_QUOTA_POLL_MS: 'abc' }, host), /LINGNET_QUOTA_POLL_MS 必须是 1000–300000 的整数/)
  assert.throws(() => quotaConfig({ ...url, LINGNET_QUOTA_POLL_MS: '999' }, host), /LINGNET_QUOTA_POLL_MS 必须是 1000–300000 的整数/)
  assert.throws(() => quotaConfig({ ...url, LINGNET_QUOTA_POLL_MS: '300001' }, host), /LINGNET_QUOTA_POLL_MS 必须是 1000–300000 的整数/)
  assert.equal(quotaConfig({ ...url, LINGNET_QUOTA_POLL_MS: '1000' }, host).pollMs, 1000)
  assert.equal(quotaConfig({ ...url, LINGNET_QUOTA_POLL_MS: '300000' }, host).pollMs, 300_000)
})

test('quota config exposes the managed fallback only on a persistent native runner', () => {
  const managed = quotaConfig({ LINGNET_MANAGED_QUOTA: '1' }, host)
  assert.equal(managed.managedQuota?.('codex', null), 'codex:-')
  assert.equal(managed.managedQuota?.('claude-code', 'supplier'), 'claude-code:supplier')
  assert.equal(quotaConfig({ LINGNET_MANAGED_QUOTA: '1' }, { ...host, persistent: false }).managedQuota, undefined)
  assert.equal(quotaConfig({}, host).managedQuota, undefined)
})
