import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultSource = fileURLToPath(new URL('../../lingnet/lingnet/api.py', import.meta.url))
const options = process.argv.slice(2)
const list = options.includes('--routes')
const source = resolve(options.find(value => value !== '--routes') ?? defaultSource)
type Scope = 'peer' | 'admin'
const groups = {
  catalog: ['sessions', 'terminals', 'directories'],
  conversation: ['chat', 'outbox', 'session-triggers', 'pricing'],
  content: ['combos', 'skills', 'memories', 'feedback', 'collection', 'favorites'],
  network: ['peers', 'targets', 'messages', 'transfers', 'files', 'task-export'],
  host: ['node', 'service', 'code-sync', 'maintainers', 'version'],
  migration: ['migration-mirror'],
}
const adminAreas = new Map(Object.entries(groups).flatMap(([area, prefixes]) => prefixes.map(prefix => [prefix, area] as const)))
const routes: { scope: Scope; method: string; path: string; area: string; line: number }[] = []
const seen = new Set<string>()
let scope: Scope | undefined
for (const [index, raw] of readFileSync(source, 'utf8').split(/\r?\n/).entries()) {
  const routeScope = /^def (peer|admin)_router\(/.exec(raw)?.[1]
  if (routeScope) scope = routeScope as Scope
  else if (/^\S/.test(raw)) scope = undefined
  if (!/^\s+@router\./.test(raw)) continue
  const route = /^\s+@router\.(get|post|put|delete|patch|head|options)\((['"])(\/[^'"]*)\2(?:[,)]|$)/.exec(raw)
  if (!scope || !route) throw new Error(`无法识别旧版公开路由：第 ${index + 1} 行`)
  const method = route[1]!.toUpperCase()
  const path = route[3]!
  const area = scope === 'peer' ? 'peer-protocol' : adminAreas.get(path.split('/')[1]!)
  const key = `${scope} ${method} ${path}`
  if (!area || seen.has(key)) throw new Error(`旧版路由未归类或重复：${key}`)
  seen.add(key)
  routes.push({ scope, method, path, area, line: index + 1 })
}
if (!routes.some(route => route.scope === 'peer') || !routes.some(route => route.scope === 'admin')) {
  throw new Error('未找到完整的旧版节点及管理接口')
}
const counts: Record<string, number> = {}
for (const route of routes) counts[route.area] = (counts[route.area] ?? 0) + 1
if (list) for (const route of routes) console.log(JSON.stringify(route))
else console.log(JSON.stringify({ inventoryOnly: true, total: routes.length, groups: counts }))
