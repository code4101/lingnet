import type { ModelEfforts } from '../src/domain.ts'
import { catalogObject as object, withCatalogProcess } from './catalog-process.ts'

const cliEfforts = ['low', 'medium', 'high', 'xhigh', 'max']

export async function discoverClaude(executable: string, cwd: string, env: NodeJS.ProcessEnv, models: readonly string[], signal: AbortSignal) {
  const found = new Map<string, ModelEfforts>()
  if (!models.length) return found
  const args = ['-p', '--bare', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--no-session-persistence', '--tools', '', '--system-prompt', '', '--setting-sources', 'user',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-chrome']
  return withCatalogProcess(executable, cwd, { ...env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, args, signal, async (send, read) => {
    const requestId = 'lingnet-model-catalog'
    send({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize', hooks: null } })
    for (;;) {
      const message = await read()
      if (message.type !== 'control_response') continue
      const response = object(message.response)
      if (response.request_id !== requestId) continue
      if (response.subtype !== 'success') throw new Error('Claude Code 模型目录请求失败')
      const rows = object(response.response).models
      if (!Array.isArray(rows) || rows.length > 400) throw new Error('Claude Code 模型目录格式无效')
      const identities = new Map<string, unknown>()
      for (const raw of rows) {
        const model = object(raw)
        const names = new Set([model.value, model.resolvedModel].filter((value): value is string =>
          typeof value === 'string' && models.includes(value)))
        if (!names.size) continue
        const reported = model.supportedEffortLevels
        if (model.supportsEffort !== false && !Array.isArray(reported)) continue
        if (Array.isArray(reported) && (reported.length > 20 || !reported.every(level => typeof level === 'string'))) {
          throw new Error('Claude Code 模型强度格式无效')
        }
        const efforts = model.supportsEffort === false ? [] : cliEfforts.filter(level => (reported as string[]).includes(level))
        const identity = typeof model.resolvedModel === 'string' && model.resolvedModel ? model.resolvedModel : model.value
        for (const name of names) {
          if (found.has(name) && (identities.get(name) !== identity || JSON.stringify(found.get(name)?.efforts) !== JSON.stringify(efforts))) {
            throw new Error('Claude Code 目录包含冲突的模型强度')
          }
          identities.set(name, identity)
          found.set(name, { efforts })
        }
      }
      return found
    }
  })
}
