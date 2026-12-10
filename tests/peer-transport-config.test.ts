import assert from 'node:assert/strict'
import test from 'node:test'
import { peerTransportConfig } from '../server/peer-transport-config.ts'

const identityEnv = { LINGNET_NODE_ID: 'test-node-1', LINGNET_NODE_TOKEN: 'x'.repeat(32) }

test('peer transport config is off without a node identity', () => {
  const config = peerTransportConfig({}, false)
  assert.equal(config.node, undefined)
  assert.equal(config.inbox, false)
  assert.equal(config.transfers, false)
  assert.equal(config.splitTransport, false)
  assert.equal(config.sharePaths, undefined)
  assert.equal(config.trashPaths, undefined)
  assert.equal(config.legacyTrashDir, undefined)
})

test('peer transport config keeps the isolation guard for a node identity', () => {
  assert.throws(() => peerTransportConfig(identityEnv, true), /节点身份不能与旧版对照或恢复演练同时启用/)
})

test('peer transport config requires a node identity for inbox, share and trash', () => {
  assert.throws(() => peerTransportConfig({ LINGNET_PEER_INBOX: '1' }, false), /节点收件需要启用节点身份/)
  assert.throws(() => peerTransportConfig({ LINGNET_PEER_FILES: '1' }, false), /节点收件需要启用节点身份/)
  assert.throws(() => peerTransportConfig({ LINGNET_PEER_SHARE_PATHS: '[]' }, false), /共享文件需要启用节点身份/)
  assert.throws(() => peerTransportConfig({ LINGNET_PEER_TRASH_PATHS: '[]' }, false), /节点回收站需要启用节点身份/)
})

test('peer transport config requires trash paths for the legacy trash directory', () => {
  assert.throws(() => peerTransportConfig({ ...identityEnv, LINGNET_PEER_LEGACY_TRASH_DIR: '/tmp/trash' }, false),
    /旧回收站接入需要设置 LINGNET_PEER_TRASH_PATHS/)
})

test('peer transport config returns the configured switches and raw paths', () => {
  const config = peerTransportConfig({ ...identityEnv, LINGNET_PEER_INBOX: '1', LINGNET_PEER_FILES: '1',
    LINGNET_PEER_SPLIT_TRANSPORT: '1', LINGNET_PEER_SHARE_PATHS: '["/share"]',
    LINGNET_PEER_TRASH_PATHS: '["/trash"]', LINGNET_PEER_LEGACY_TRASH_DIR: '/legacy' }, false)
  assert.equal(config.node?.nodeId, 'test-node-1')
  assert.equal(config.inbox, true)
  assert.equal(config.transfers, true)
  assert.equal(config.splitTransport, true)
  assert.equal(config.sharePaths, '["/share"]')
  assert.equal(config.trashPaths, '["/trash"]')
  assert.equal(config.legacyTrashDir, '/legacy')
})
