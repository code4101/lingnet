import type { ModelEfforts } from '../src/domain.ts'
import { catalogObject as object, withCatalogProcess } from './catalog-process.ts'
import { validEffort } from './runtime-model.ts'

type Json = Record<string, unknown>

export async function discoverCodex(executable: string, cwd: string, env: NodeJS.ProcessEnv, models: readonly string[], signal: AbortSignal) {
  const found = new Map<string, ModelEfforts>()
  if (!models.length) return found
  return withCatalogProcess(executable, cwd, env, ['app-server', '--listen', 'stdio://'], signal, async (write, read) => {
    let sequence = 0
    async function request(method: string, params: Json) {
      const id = ++sequence
      write({ id, method, params })
      for (;;) {
        const message = await read()
        if (message.id !== id || typeof message.method === 'string') continue
        if (message.error || !message.result) throw new Error('Codex 模型目录请求失败')
        return object(message.result)
      }
    }
    await request('initialize', { clientInfo: { name: 'lingnet', title: 'LingNet', version: '2' } })
    write({ method: 'initialized' })
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 8; page++) {
      const result = await request('model/list', { limit: 50, includeHidden: false, ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(result.data) || result.data.length > 50) throw new Error('Codex 模型目录格式无效')
      for (const raw of result.data) {
        const entry = object(raw)
        const model = entry.model
        if (typeof model !== 'string' || !models.includes(model) || entry.hidden === true || !Array.isArray(entry.supportedReasoningEfforts)) continue
        if (entry.supportedReasoningEfforts.length > 20) throw new Error('Codex 模型强度格式无效')
        const values = entry.supportedReasoningEfforts.map(level => object(level).reasoningEffort)
        if (!values.every(validEffort)) throw new Error('Codex 模型强度格式无效')
        const efforts = [...new Set(values)]
        const preferred = entry.defaultReasoningEffort
        const capabilities = { efforts, ...(typeof preferred === 'string' && efforts.includes(preferred) ? { defaultEffort: preferred } : {}) }
        if (found.has(model) && JSON.stringify(found.get(model)) !== JSON.stringify(capabilities)) {
          throw new Error('Codex 目录包含冲突的模型强度')
        }
        found.set(model, capabilities)
      }
      if (result.nextCursor === null || result.nextCursor === undefined) return found
      const next = result.nextCursor
      if (typeof next !== 'string' || !next || next.length > 4096 || cursors.has(next)) throw new Error('Codex 模型目录游标无效')
      cursors.add(next)
      cursor = next
    }
    throw new Error('Codex 模型目录超过分页上限')
  })
}
