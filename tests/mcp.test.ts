import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Server, Store } from '../server/mcp.ts'

function workspace() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-mcp-'))
  mkdirSync(temp.path, { recursive: true })
  const db = new DatabaseSync(join(temp.path, 'node-peers.sqlite'))
  try {
    db.exec(`CREATE TABLE peers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE, token TEXT NOT NULL,
      notes TEXT NOT NULL, node_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unknown',
      configured_runtime TEXT NOT NULL DEFAULT '', capabilities TEXT NOT NULL DEFAULT '[]',
      checked_at INTEGER, error TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0)`)
    db.prepare('INSERT INTO peers (id, name, url, token, notes, node_id, status, capabilities) VALUES (?,?,?,?,?,?,?,?)')
      .run('peer-a', '设备甲', 'http://127.0.0.1:8794/api/lingnet', 'token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        '负责构建', 'node-a', 'online', '["turns","steer"]')
  } finally { db.close() }
  return temp
}

test('the tool store reads the peer roster without writing to it', () => {
  using temp = workspace()
  const store = new Store(temp.path, { LINGNET_NODE_ID: 'node-local', LINGNET_NODE_NAME: '本机' })
  try {
    assert.equal(store.nodeId, 'node-local')
    assert.equal(store.nodeName, '本机')
    assert.deepEqual(store.peer('peer-a').node_id, 'node-a')
    assert.deepEqual(store.peer('node-a').id, 'peer-a')
    assert.deepEqual(store.peer('设备甲').id, 'peer-a')
    assert.throws(() => store.peer('不存在'), /没有这台设备/)
    assert.deepEqual(store.list(), [{ peer: '设备甲', id: 'peer-a', node_id: 'node-a', status: 'online',
      runtime: null, notes: '负责构建', capabilities: ['turns', 'steer'] }])
  } finally { store.close() }
})

test('a peer without a node identity cannot receive tasks', () => {
  using temp = workspace()
  const db = new DatabaseSync(join(temp.path, 'node-peers.sqlite'))
  try { db.prepare('UPDATE peers SET node_id = ?').run('') } finally { db.close() }
  const store = new Store(temp.path, { LINGNET_NODE_ID: 'node-local' })
  try { assert.throws(() => store.peer('peer-a'), /还没有节点身份/) } finally { store.close() }
})

test('topic links resume one peer session and expire only when unnamed', () => {
  using temp = workspace()
  const store = new Store(temp.path, { LINGNET_NODE_ID: 'node-local' })
  try {
    assert.equal(store.link('peer-a', 'ref-1', '构建'), undefined)
    store.saveLink('peer-a', 'ref-1', '构建', 'session-1')
    store.saveLink('peer-a', 'ref-1', '', 'session-2')
    assert.equal(store.link('peer-a', 'ref-1', '构建'), 'session-1')
    assert.equal(store.link('peer-a', 'ref-1', ''), 'session-2')
    const db = new DatabaseSync(join(temp.path, 'mcp-links.sqlite'))
    try {
      db.prepare("UPDATE links SET updated = updated - 100000 WHERE topic = ''").run()
    } finally { db.close() }
    assert.equal(store.link('peer-a', 'ref-1', ''), undefined)
    assert.equal(store.link('peer-a', 'ref-1', '构建'), 'session-1')
    assert.equal(store.link('peer-a', '', '构建'), undefined)
  } finally { store.close() }
})

test('the MCP server exposes the nine peer tools', async () => {
  using temp = workspace()
  const store = new Store(temp.path, { LINGNET_NODE_ID: 'node-local', LINGNET_NODE_NAME: '本机' })
  const server = new Server(store)
  const call = async (message: Record<string, unknown>) => await server.handle(message) as any
  try {
    const initialized = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    assert.equal(initialized.result.serverInfo.name, 'lingnet')
    assert.equal(initialized.result.capabilities.tools !== undefined, true)
    const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name).sort(), [
      'ask_peer', 'cancel_turn', 'delete_file', 'fetch_file', 'get_turn', 'list_peers',
      'run_command', 'send_file', 'send_message',
    ])
    assert.equal(await call({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined)
    const unknown = await call({ jsonrpc: '2.0', id: 3, method: 'tools/nope', params: {} })
    assert.equal(unknown.error.code, -32601)
  } finally { store.close() }
})

test('a local node identity is required before the store opens', () => {
  using temp = workspace()
  assert.throws(() => new Store(temp.path, {}), /本机节点身份/)
  assert.throws(() => new Store(temp.path, { LINGNET_NODE_ID: '../bad' }), /本机节点身份/)
})
