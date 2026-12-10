import { once } from 'node:events'
import { createServer } from 'node:http'

export const terminalFixtureToken = 'isolated-terminal-catalog-fixture'
const ai = 'claude-code' as const
export const terminalFixtureSessions = { terminal: { ai, id: 'terminal-case' }, web: { ai, id: 'web-case' },
  auto: { ai, id: 'auto-case' }, archive: { ai, id: 'archived-case' } }

export async function legacyTerminalFixture() {
  const row = (id: string, name: string) => ({ ai, id, name, status: 'idle', updated_at: 1795581000 })
  const requests: { method?: string; path: string }[] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://127.0.0.1').pathname.replace(/^\/api\/lingnet\/admin/, '')
    requests.push({ method: req.method, path })
    if (req.headers.authorization !== 'Bearer ' + terminalFixtureToken) return res.writeHead(403).end()
    if (req.method !== 'GET') return res.writeHead(405).end()
    const json = (data: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (path === '/sessions') return json({
      folders: [{ id: 'terminal', name: '网页区', settings: { harness: ai } }], terminal_label: 'iTerm2 终端',
      web: [{ ...row('terminal-case', '过期网页镜像'), folder: 'terminal' }, { ...row('web-case', '网页保留'), folder: 'terminal' }],
      terminal: [row('terminal-case', '终端标签')],
      auto: [row('terminal-case', '重复终端'), row('web-case', '重复网页'), row('auto-case', '自动启动记录')],
    })
    if (path === '/sessions/history') return json({ items: [row('auto-case', '重复归档'), row('archived-case', '已归档记录')], has_more: false })
    if (path === '/sessions/folders/terminal/permissions') return json({
      id: 'terminal', owner: 'legacy-owner', permissions: { manage: ['legacy-owner'], edit: [], read: [] },
    })
    if (path === '/feedback') return json({ total: 0, items: [] })
    if (path === '/feedback/export') return res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end('')
    if (path === '/feedback/categories' || path === '/favorites') return json([])
    if (/^\/outbox\/claude-code\/[-\w]+$/.test(path)) return json({ items: [] })
    if (/^\/chat\/claude-code\/sessions\/[-\w]+\/messages$/.test(path)) return json({
      start: 0, total: 1, items: [{ mid: 'legacy-user', kind: 'user', text: '隔离终端转录记录', ts: 1795581000 }],
    })
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('旧终端夹具未启动')
  return { origin: 'http://127.0.0.1:' + address.port, requests, async close() {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  } }
}
