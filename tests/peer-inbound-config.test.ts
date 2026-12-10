import assert from 'node:assert/strict'
import test from 'node:test'
import { peerInboundConfig, peerTaskIntakeConfig, type PeerTaskIntakePresence } from '../server/peer-inbound-config.ts'

const token = 'a'.repeat(32)
const nodeToken = 'b'.repeat(32)
const absent = { node: false, hosted: false }
const nodeOnly = { node: true, hosted: false }

test('peer inbound config is off by default', () => {
  const config = peerInboundConfig({}, absent)
  assert.equal(config.inboxAdmin, undefined)
  assert.equal(config.enablePeerDirectory, false)
  assert.equal(config.taskArchivePath, undefined)
  assert.equal(config.exposeTaskArchive, false)
})

test('peer inbound config rejects weak or node-identical inbox admin tokens', () => {
  assert.throws(() => peerInboundConfig({ LINGNET_PEER_INBOX_ADMIN_TOKEN: 'short' }, nodeOnly),
    /节点收件管理令牌至少 32 位且不能与节点令牌相同/)
  assert.throws(() => peerInboundConfig({ LINGNET_PEER_INBOX_ADMIN_TOKEN: nodeToken, LINGNET_NODE_TOKEN: nodeToken }, nodeOnly),
    /节点收件管理令牌至少 32 位且不能与节点令牌相同/)
})

test('peer inbound config exposes the inbox admin checker without a host', () => {
  const config = peerInboundConfig({ LINGNET_PEER_INBOX_ADMIN_TOKEN: token }, nodeOnly)
  assert.equal(config.inboxAdmin?.(token), true)
  assert.equal(config.inboxAdmin?.(nodeToken), false)
  assert.equal(peerInboundConfig({ LINGNET_PEER_INBOX_ADMIN_TOKEN: token }, { node: true, hosted: true }).inboxAdmin, undefined)
})

test('peer inbound config requires a node identity and inbox admin for the directory', () => {
  assert.throws(() => peerInboundConfig({ LINGNET_PEER_DIRECTORY: '1' }, absent), /节点通讯录需要节点身份和收件管理权限/)
  assert.throws(() => peerInboundConfig({ LINGNET_PEER_DIRECTORY: '1' }, nodeOnly), /节点通讯录需要节点身份和收件管理权限/)
  assert.equal(peerInboundConfig({ LINGNET_PEER_DIRECTORY: '1', LINGNET_PEER_INBOX_ADMIN_TOKEN: token }, nodeOnly)
    .enablePeerDirectory, true)
  assert.equal(peerInboundConfig({ LINGNET_PEER_DIRECTORY: '1' }, { node: true, hosted: true }).enablePeerDirectory, true)
})

test('peer inbound config ties the protocol archive exposure to its directory', () => {
  assert.throws(() => peerInboundConfig({ LINGNET_PEER_TASK_ARCHIVE_V1: '1' }, absent),
    /节点协议任务历史需要配置已验封的归档目录/)
  const config = peerInboundConfig({ LINGNET_PEER_TASK_ARCHIVE_DIR: '/tmp/archive', LINGNET_PEER_TASK_ARCHIVE_V1: '1' },
    { node: true, hosted: true })
  assert.equal(config.taskArchivePath, '/tmp/archive')
  assert.equal(config.exposeTaskArchive, true)
})

const ready: PeerTaskIntakePresence = { node: true, hosted: false, legacy: false, memory: false, persistent: true,
  available: () => true }
const intakeError = /节点任务接待要求持久工作区、可用原生运行器，宿主须显式启用接待/

test('peer task intake is off by default and ignores runtime settings until enabled', () => {
  assert.deepEqual(peerTaskIntakeConfig({}, ready),
    { receivePeerTasks: false, receiveHostedPeerTasks: false, peerRuntimes: [] })
  assert.deepEqual(peerTaskIntakeConfig({ LINGNET_PEER_TASK_RUNTIMES: 'dsh' }, ready),
    { receivePeerTasks: false, receiveHostedPeerTasks: false, peerRuntimes: [] })
})

test('peer task intake requires a node, persistent workspace and available native runtimes', () => {
  assert.deepEqual(peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, ready),
    { receivePeerTasks: true, receiveHostedPeerTasks: false, peerRuntimes: ['codex'] })
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, { ...ready, node: false }), intakeError)
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, { ...ready, legacy: true }), intakeError)
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, { ...ready, memory: true }), intakeError)
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, { ...ready, persistent: false }), intakeError)
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, { ...ready, available: () => false }), intakeError)
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: 'audio' }, ready), intakeError)
})

test('peer task intake requires hosted reception to be explicit in host mode', () => {
  assert.throws(() => peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1' }, { ...ready, hosted: true }), intakeError)
  assert.deepEqual(peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1', LINGNET_HOST_PEER_TASKS: '1' }, { ...ready, hosted: true }),
    { receivePeerTasks: true, receiveHostedPeerTasks: true, peerRuntimes: ['codex'] })
})

test('peer task intake trims and de-duplicates runtimes in declaration order', () => {
  assert.deepEqual(peerTaskIntakeConfig({ LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: ' dsh , codex , dsh ' }, ready),
    { receivePeerTasks: true, receiveHostedPeerTasks: false, peerRuntimes: ['dsh', 'codex'] })
})
