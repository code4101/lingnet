import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { keyOf, type Overview, type Session } from '../src/domain.ts'
import { auditLegacyMigration, readSharedMigrationActivity } from '../server/legacy-migration-audit.ts'
import { LegacyArchivePaginationMoved, LegacyReader } from '../server/legacy-reader.ts'
import { legacyDeliverySessionLimit } from '../server/legacy-delivery-source.ts'

const session = (id: string, fields: Partial<Session> = {}): Session => ({ ai: 'codex', id, name: id,
  folder: 'web', parent: null, updatedAt: 1000, status: 'idle', archived: false, memoCount: 0, queueCount: 0, ...fields })
const directory = (sessions: Session[]): Overview => ({ mode: 'compatibility', folders: [], sessions })

test('migration audit detects changes, live work, undrained delivery and unavailable parents', async () => {
  const ready = session('ready')
  const parent = session('parent', { status: 'busy' })
  const child = session('child', { parent })
  const grandchild = session('grandchild', { parent: child })
  const changed = session('changed')
  const queued = session('queued')
  const moving = session('moving')
  const shared = session('shared')
  const archivedLive = session('archived-live', { archived: true })
  const runtimeOnly = session('runtime-only')
  const snapshot = [grandchild, child, parent, ready, changed, queued, moving, shared, archivedLive]
  let views = 0, captures = 0
  const report = await auditLegacyMigration({
    migrationNodeId: async () => 'legacy-node',
    migrationActivity: async () => ({ sessions: [archivedLive, runtimeOnly], unassignedRuntimes: [] }),
    migrationDirectory: async full => {
      assert.equal(full, true)
      return views++ === 0 ? directory(snapshot) :
        directory([...snapshot.map(row => row === changed ? { ...row, updatedAt: 2000 } : row), session('added')])
    },
  }, async (targets, node) => {
    assert.equal(node, 'legacy-node')
    assert.deepEqual(targets.map(keyOf), snapshot.map(keyOf))
    const newer = captures++ === 1
    return { sha256: '', sessions: new Map(targets.map(target => [keyOf(target), {
      view: { items: [], ...(target.id === 'queued' ? { turn_status: 'running' } : {}),
        ...(target.id === 'archived-live' ? { holding: true } : {}),
        ...(target.id === 'moving' ? { manual_paused: newer } : {}) },
      receipts: [],
    }])) }
  }, { node: 'other-host', running: new Set([keyOf(shared)]), unassignedRuntimes: [] })
  assert.deepEqual(report.ready, [{ ai: 'codex', id: 'ready' }])
  assert.deepEqual(Object.fromEntries(report.blocked.map(({ target, reasons }) => [target.id, reasons])), {
    parent: ['running'], changed: ['directory-changed'], queued: ['queue-not-quiescent'],
    moving: ['delivery-changed'], shared: ['shared-runtime-running'], added: ['directory-changed'],
    'archived-live': ['running', 'queue-not-quiescent'], 'runtime-only': ['running'],
    child: ['parent-blocked'], grandchild: ['parent-blocked'],
  })
  assert.equal(report.directoryOrderChanged, true)
  assert.deepEqual(report.stoppedQueuePreview, { requiresHold: 1, stillUnresolved: 1 })
  assert.equal(report.fullDirectoryPreflightClear, false)
  assert.equal(captures, 2)
})

test('full-directory preflight flags unassigned tasks on either host without inventing a session ID', async () => {
  const idle = session('idle')
  for (const activity of ['none', 'first', 'last', 'shared-unassigned', 'shared-assigned'] as const) {
    let reads = 0
    const report = await auditLegacyMigration({
      migrationNodeId: async () => 'legacy-node',
      migrationDirectory: async () => directory([idle]),
      migrationActivity: async () => ({ sessions: [], unassignedRuntimes: activity === (reads++ ? 'last' : 'first') ? ['codex'] : [] }),
    }, async () => ({ sha256: '', sessions: new Map([[keyOf(idle), { view: { items: [] }, receipts: [] }]]) }), {
      node: 'other-host', running: new Set(activity === 'shared-assigned' ? ['codex/other-session'] : []),
      unassignedRuntimes: activity === 'shared-unassigned' ? ['claude-code'] : [],
    })
    assert.deepEqual(report.ready, [{ ai: 'codex', id: 'idle' }])
    assert.deepEqual(report.blocked, [])
    assert.deepEqual(report.unassignedRuntimes, activity === 'first' || activity === 'last' ? ['codex'] : [])
    assert.deepEqual(report.sharedUnassignedRuntimes, activity === 'shared-unassigned' ? ['claude-code'] : [])
    assert.equal(report.sharedRuntimeActive, activity.startsWith('shared'))
    assert.equal(report.fullDirectoryPreflightClear, activity === 'none')
    assert.equal(reads, 2)
  }
})

test('online migration audit resamples a moved archive without declaring it quiescent', async () => {
  const old = session('archived', { archived: true })
  let reads = 0
  const report = await auditLegacyMigration({
    migrationNodeId: async () => 'legacy-node',
    migrationActivity: async () => ({ sessions: [], unassignedRuntimes: [] }),
    migrationDirectory: async () => {
      if (++reads === 1) throw new LegacyArchivePaginationMoved()
      return directory([old])
    },
  }, async () => ({ sha256: '', sessions: new Map([[keyOf(old), { view: { items: [] }, receipts: [] }]]) }))
  assert.equal(report.archivePaginationRetries, 1)
  assert.equal(report.fullDirectoryPreflightClear, false)
  assert.equal(report.observed, 1)
  assert.equal(reads, 3)
})

test('shared migration activity requires an explicit observation of unassigned runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lingnet-migration-audit-'))
  const file = join(root, 'peer.json')
  try {
    const report = { node: 'legacy-node', blocked: [{ target: { ai: 'codex', id: 'assigned' }, reasons: ['running'] }] }
    await writeFile(file, JSON.stringify(report))
    await assert.rejects(readSharedMigrationActivity(file), /请重新运行预检/)
    await writeFile(file, JSON.stringify({ ...report, unassignedRuntimes: ['dsh'] }))
    assert.deepEqual(await readSharedMigrationActivity(file), {
      node: 'legacy-node', running: new Set(['codex/assigned']), unassignedRuntimes: ['dsh'],
    })
  } finally {
    await rm(file, { force: true })
    await rmdir(root)
  }
})

test('a quiet directory beyond the sealing limit stays auditable but is not clear to stage', async () => {
  const rows = Array.from({ length: legacyDeliverySessionLimit + 1 }, (_, index) => session('archive-' + index))
  const windows: number[] = []
  const report = await auditLegacyMigration({
    migrationNodeId: async () => 'legacy-node',
    migrationDirectory: async () => directory(rows),
    migrationActivity: async () => ({ sessions: [], unassignedRuntimes: [] }),
  }, async targets => {
    windows.push(targets.length)
    return { sha256: '', sessions: new Map(targets.map(target =>
      [keyOf(target), { view: { items: [] }, receipts: [] }])) }
  })
  assert.equal(windows.reduce((total, length) => total + length, 0), 2 * rows.length)
  assert.equal(Math.max(...windows), 1024)
  assert.equal(report.ready.length, rows.length)
  assert.equal(report.scopeWithinBatchLimit, false)
  assert.equal(report.fullDirectoryPreflightClear, false)
})

test('catalog audit merges terminal overlap and rejects incomplete archive pages', async () => {
  let scenario = 'overlap'
  const row = (id: string) => ({ ai: 'codex', id, updated_at: 1 })
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://localhost')
    response.setHeader('content-type', 'application/json')
    if (path.pathname.endsWith('/node')) return response.end(JSON.stringify({ config: { node_id: 'legacy-node' } }))
    if (path.pathname.endsWith('/codex/runs')) return response.end(JSON.stringify([
      { ai: 'codex', session_id: 'archived', done: false, prompt: 'private' },
      { ai: 'codex', session_id: null, done: false },
    ]))
    if (path.pathname.endsWith('/claude-code/runs')) return response.end('[]')
    if (path.pathname.endsWith('/dsh/runs')) {
      response.statusCode = 404
      return response.end(JSON.stringify({ detail: '本机没有这个 AI：dsh' }))
    }
    if (path.pathname.endsWith('/history')) {
      if (scenario === 'denied') { response.statusCode = 403; response.end('{}'); return }
      if (scenario === 'truncated') {
        response.setHeader('connection', 'close')
        response.setHeader('content-length', '1000')
        response.end('{}')
        return
      }
      const first = path.searchParams.get('offset') === '0'
      response.end(JSON.stringify({ has_more: first, items: first ? [row('archived')] :
        [row(scenario === 'repeat' ? 'archived' : 'terminal')] }))
    } else response.end(JSON.stringify({ web: [], auto: [], terminal: [row('terminal')], folders: [],
      viewer: scenario === 'restricted' ? { id: 'limited', superuser: false } : null }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address !== 'string')
    const reader = new LegacyReader('http://127.0.0.1:' + address.port, 'fixture')
    const catalog = await reader.migrationDirectory()
    assert.deepEqual(catalog.sessions.map(keyOf), ['codex/terminal', 'codex/archived'])
    assert.deepEqual(await reader.migrationActivity(), {
      sessions: [{ ai: 'codex', id: 'archived' }], unassignedRuntimes: ['codex'],
    })
    scenario = 'restricted'
    await assert.rejects(auditLegacyMigration(reader, async () => assert.fail('restricted viewer must not reach the delivery snapshot')),
      /要求旧版超管身份/)
    scenario = 'repeat'
    await assert.rejects(reader.migrationDirectory(), /归档目录分页期间出现重复会话/)
    scenario = 'denied'
    await assert.rejects(reader.migrationDirectory(), (error: Error & { status?: number }) => error.status === 403)
    scenario = 'truncated'
    await assert.rejects(reader.migrationDirectory(), (error: Error & { status?: number }) =>
      error.status === 503 && error.cause instanceof Error && /\/history \w+$/.test(error.cause.message))
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})
