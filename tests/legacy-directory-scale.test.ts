import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT
const execute = promisify(execFile)

test('full directory seals 1025 archived sessions and shares evidence for 64 drafts',
  { skip: !python || !legacyRoot, timeout: 120_000 }, async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-directory-scale-'))
    const source = join(scratch.path, 'source')
    const candidate = join(scratch.path, 'candidate')
    mkdirSync(source)
    writeFileSync(join(source, 'node.json'), JSON.stringify({ node_id: 'scale-source' }))
    await execute(python!, ['-c',
      'import sys; from pathlib import Path; from lingnet.store import Store; from lingnet.feedback import Feedback; ' +
      'root=Path(sys.argv[1]); store=Store(root / "lingnet.db"); Feedback(root / "feedback.db"); ' +
      'store.rename_session("codex", "history-1024", "last persisted title")', source],
    { cwd: legacyRoot, windowsHide: true, timeout: 15_000 })
    const rows = Array.from({ length: 1025 }, (_, index) => ({
      ai: 'codex', id: 'history-' + index, name: '历史 ' + index, updated_at: 1795581000 - index, status: 'closed',
    }))
    const drafts = Array.from({ length: 64 }, (_, index) => ({
      ai: 'codex', id: 'draft-' + index, name: '草稿 ' + index, folder: 'drafts', cwd: '',
      created_at: 1795582000 + index, updated_at: 1795582000 + index, status: 'idle', replaces: [],
    }))
    const token = 'isolated-scale-test-token'
    const archiveOffsets = new Set<number>()
    let catalogReads = 0
    const legacy = createServer((request, response) => {
      assert.equal(request.method, 'GET')
      assert.equal(request.headers.authorization, 'Bearer ' + token)
      const url = new URL(request.url!, 'http://127.0.0.1')
      const route = url.pathname.replace(/^\/api\/lingnet\/admin/, '')
      const json = (data: unknown) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
      if (route === '/node') return json({ config: { node_id: 'scale-source' } })
      if (route === '/sessions') {
        catalogReads++
        return json({ folders: [{ id: 'drafts', name: '草稿' }], web: drafts, terminal: [], auto: [], viewer: null })
      }
      if (route === '/sessions/folders/drafts/permissions') {
        return json({ id: 'drafts', owner: '', configured: true, permissions: { manage: [], edit: [], read: [] } })
      }
      if (route === '/sessions/history') {
        const offset = Number(url.searchParams.get('offset'))
        const limit = Number(url.searchParams.get('limit'))
        archiveOffsets.add(offset)
        return json({ items: rows.slice(offset, offset + limit), has_more: offset + limit < rows.length })
      }
      if (route.endsWith('/runs') || route === '/feedback/categories' || route === '/favorites') return json([])
      if (route === '/feedback') return json({ total: 0 })
      if (route === '/feedback/export') return response.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end()
      if (route.startsWith('/outbox/')) return json({ migration: 3, items: [], manual_paused: false })
      if (route.endsWith('/settings')) return json({ settings: {} })
      if (route.endsWith('/messages') && route.includes('/sessions/draft-')) {
        return response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: '会话不存在' }))
      }
      if (route.endsWith('/messages')) return json({ items: [{ kind: 'text', mid: 'answer', ts: 1795581000,
        text: '隔离归档样本' }], start: 0, total: 1 })
      return response.writeHead(404).end()
    })
    legacy.listen(0, '127.0.0.1')
    await once(legacy, 'listening')
    try {
      const address = legacy.address()
      assert.ok(address && typeof address !== 'string')
      const env = { ...process.env, LINGNET_LEGACY_URL: 'http://127.0.0.1:' + address.port,
        LINGNET_LEGACY_TOKEN: token }
      const { stdout } = await execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-directory', candidate,
        '--delivery-python', python!, '--delivery-data', source], { env, windowsHide: true, timeout: 95_000 })
      const total = rows.length + drafts.length
      assert.partialDeepStrictEqual(JSON.parse(stdout), {
        completeDirectory: true, sessions: total, messages: rows.length, registeredWithoutTranscript: drafts.length,
      })
      assert.equal(catalogReads, 5)
      const manifest = JSON.parse(readFileSync(join(candidate, 'legacy-history.json'), 'utf8'))
      assert.deepEqual(manifest.sessions.map((row: { source: { id: string } }) => row.source.id), [...drafts, ...rows].map(row => row.id))
      assert.equal(manifest.sessions.at(-1).manualName, 'last persisted title')
      assert.ok(Math.max(...archiveOffsets) >= 1000)
      const verified = await execute(process.execPath, ['server/recovery-cli.ts', 'verify-legacy-history', candidate],
        { windowsHide: true, timeout: 10_000 })
      assert.partialDeepStrictEqual(JSON.parse(verified.stdout), { verified: true, completeDirectory: true, sessions: total })
      const mapping = join(scratch.path, 'mapping.json')
      const acl = join(scratch.path, 'acl-candidate')
      const native = join(scratch.path, 'native-candidate')
      writeFileSync(mapping, JSON.stringify({ target: { issuer: 'codeyun', origin: 'http://127.0.0.1:19374',
        verifier: 'http://127.0.0.1:19373/identity' }, accounts: [], superuserOnly: ['history'] }))
      const recover = (...args: string[]) => execute(process.execPath, ['server/recovery-cli.ts', ...args],
        { windowsHide: true, timeout: 45_000 })
      await recover('stage-legacy-acl', candidate, mapping, acl)
      await recover('stage-legacy-hosted-takeover', acl, native, '--source-stopped')
      const baseline = await recover('verify-legacy-hosted-takeover', native, '--complete-baseline', acl, candidate,
        '--stopped-delivery', python!, source)
      assert.partialDeepStrictEqual(JSON.parse(baseline.stdout), {
        verified: true, completeDirectory: true, stoppedDeliveryMatches: true, sessions: total,
      })
    } finally {
      legacy.closeAllConnections()
      await new Promise<void>(done => legacy.close(() => done()))
    }
  })
