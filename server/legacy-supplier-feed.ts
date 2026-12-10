import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ChatMessage, Harness, MessageCost } from '../src/domain.ts'
import { validModelId } from './runtime-model.ts'

const mcpEnvNames = ['LINGNET_TRACE', 'LINGNET_DATA_DIR', 'LINGNET_NODE_ID', 'LINGNET_NODE_NAME',
  'LINGNET_PEER_INBOX_DIR', 'LINGNET_PEER_NOTIFY_COMMAND', 'LINGNET_LOCAL_REF'] as const

function providerUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('宿主供应地址无效')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('宿主供应地址无效')
  return value
}

export class LegacySupplierFeed {
  private url: URL
  private token: string
  private messagePrices = new Map<string, { cost: MessageCost | null; expiresAt: number }>()

  constructor(address: string, token: string) {
    const url = new URL(address)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/supplier' ||
      url.username || url.password || url.search || url.hash || !/^[\w-]{32,128}$/.test(token)) {
      throw new Error('宿主供应接口须使用带认证的回环地址')
    }
    this.url = url
    this.token = token
  }

  private async read(url: URL, signal: AbortSignal, limit: number, payload?: unknown) {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(payload ? 1_200 : 5_000)]),
      ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
      headers: { Authorization: 'Bearer ' + this.token, ...(payload ? { 'Content-Type': 'application/json' } : {}) } })
    const size = Number(response.headers.get('Content-Length'))
    if (!response.ok || !Number.isInteger(size) || size <= 0 || size > limit) {
      await response.body?.cancel()
      throw new Error('宿主供应接口暂不可用')
    }
    return response.json()
  }

  policies(signal: AbortSignal): Promise<unknown> {
    return this.read(new URL('/policies', this.url), signal, 4 * 1024 * 1024)
  }

  agentSettings(ai: 'codex' | 'claude-code', signal: AbortSignal): Promise<unknown> {
    return this.read(new URL('/agent-settings/' + (ai === 'codex' ? 'codex' : 'claude'), this.url), signal, 128 * 1024)
  }

  async lingnetMcp(signal: AbortSignal, localRef?: string) {
    // Both launcher generations serve this authenticated path. The reference belongs to this turn's child.
    const config = await this.read(new URL('/claude-mcp', this.url), signal, 16 * 1024)
    const server = config?.lingnet
    const supplied = server?.env
    if (typeof server?.command !== 'string' || !isAbsolute(server.command) || !Array.isArray(server.args) ||
        server.args.length < 1 || server.args.length > 16 || !server.args.every((arg: unknown) => typeof arg === 'string' && arg.length <= 4096) ||
        !supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('宿主灵网 MCP 配置无效')
    // 原生工具进程只继承宿主明确给出的会话标识，不把宿主其余环境带进运行器。
    const env: Record<string, string> = {}
    for (const name of mcpEnvNames) {
      const value = supplied[name]
      if (typeof value === 'string' && value.length <= 4096) env[name] = value
    }
    if (!env.LINGNET_TRACE && !env.LINGNET_NODE_ID) throw new Error('宿主灵网 MCP 配置缺少节点标识')
    if (localRef !== undefined) {
      if (!localRef.trim() || localRef.length > 120 || /[\x00-\x1f\x7f]/.test(localRef)) throw new Error('本机会话编号无效')
      env.LINGNET_LOCAL_REF = localRef.trim()
    }
    return { mcpServers: { lingnet: { command: server.command, args: server.args, env } } }
  }

  async nativeOwner(id: string, signal: AbortSignal) {
    const result = await this.read(new URL('/native-owner', this.url), signal, 1024)
    return result?.id === id
  }

  private priceCandidates(messages: ChatMessage[]) {
    return messages.flatMap(({ role, model, usage, createdAt }) => {
      if (role !== 'assistant' || !validModelId(model) || !usage || usage.estimatedCost || usage.incomplete || usage.priceUnavailable ||
          usage.input === undefined || usage.output === undefined) return []
      const request = { model, at: createdAt, tokens: { input: usage.input, output: usage.output, cached_input: usage.cachedInput,
        cache_write_input: usage.cacheWriteInput, cache_write_long_input: usage.cacheWriteLongInput, scope: usage.scope } }
      return [{ key: JSON.stringify(request), request, usage }]
    })
  }

  /** 已缓存的报价同步落到消息上，读会话不必等宿主报价接口。 */
  applyCachedPrices(messages: ChatMessage[]) {
    const now = Date.now()
    for (const { key, usage } of this.priceCandidates(messages)) {
      const entry = this.messagePrices.get(key)
      if (entry?.cost && entry.expiresAt > now) usage.estimatedCost = entry.cost
    }
  }

  /** 拉取缺少的报价并应用缓存；返回本次是否补上了新的估算。 */
  async priceMessages(messages: ChatMessage[], signal: AbortSignal) {
    const requests = new Map<string, object>()
    const now = Date.now()
    const candidates = this.priceCandidates(messages)
    for (const { key, request } of candidates) {
      if ((this.messagePrices.get(key)?.expiresAt ?? 0) <= now) requests.set(key, request)
    }
    // 宿主一次最多接受 100 行；长会话必须分批，否则整批被拒，所有报价都补不上。
    const pending = [...requests.entries()]
    for (let start = 0; start < pending.length; start += 100) {
      const chunk = pending.slice(start, start + 100)
      try {
        const prices: (MessageCost | null)[] = await this.read(new URL('/message-prices', this.url), signal, 256 * 1024,
          chunk.map(([, request]) => request))
        if (!Array.isArray(prices) || prices.length !== chunk.length) continue
        for (const [index, [key]] of chunk.entries()) {
          const cost = prices[index] ?? null
          if (cost && (!Number.isFinite(cost.usd) || cost.usd < 0)) continue
          this.messagePrices.set(key, { cost, expiresAt: now + (cost ? 300_000 : 60_000) })
        }
      } catch {
        // Pricing is reference data. A missing estimate must not hide the conversation.
      }
    }
    while (this.messagePrices.size > 512) this.messagePrices.delete(this.messagePrices.keys().next().value!)
    let changed = false
    const applied = Date.now()
    for (const { key, usage } of candidates) {
      const entry = this.messagePrices.get(key)
      if (entry?.cost && entry.expiresAt > applied && !usage.estimatedCost) {
        usage.estimatedCost = entry.cost
        changed = true
      }
    }
    return changed
  }

  async resolve(harness: Harness, resource: string, model: string, signal: AbortSignal) {
    const url = new URL(this.url)
    url.search = new URLSearchParams({ harness, resource, model }).toString()
    try {
      const row = await this.read(url, signal, 16_384)
      if (row?.harness !== harness || row.resource !== resource || row.model !== model || !validModelId(row.wireModel) ||
        typeof row.account !== 'boolean' || row.account !== (resource === 'account:' + harness) ||
        typeof row.provider !== 'string') throw new Error('invalid provider identity')
      const { wireModel, provider } = row
      const env: NodeJS.ProcessEnv = {}
      const args: string[] = []
      if (harness === 'claude-code') {
        env.ANTHROPIC_BASE_URL = env.ANTHROPIC_API_KEY = env.ANTHROPIC_AUTH_TOKEN = env.ANTHROPIC_CUSTOM_HEADERS = ''
      }
      if (row.account) {
        if (harness === 'dsh') throw new Error('unknown account provider')
        if (harness === 'codex') args.push('-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"')
        return { wireModel, provider, env, args, modelProvider: harness === 'codex' ? 'openai' : undefined }
      }
      const base = providerUrl(row.baseUrl)
      const key = row.key
      if (typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error('invalid provider credential')
      let modelProvider: string | undefined
      if (harness === 'codex') {
        const id = row.codexProviderId
        if (typeof id !== 'string' || !/^lingnet_[a-f0-9]{16}$/.test(id)) throw new Error('invalid Codex provider id')
        modelProvider = id
        const prefix = `model_providers.${id}`
        args.push('-c', 'model_provider=' + JSON.stringify(id), '-c', `${prefix}.name="LingNet"`,
          '-c', `${prefix}.base_url=${JSON.stringify(base)}`, '-c', `${prefix}.env_key="LINGNET_CODEX_API_KEY"`,
          '-c', `${prefix}.wire_api="responses"`)
        if (row.provider === 'opencode-go') args.push('-c', `${prefix}.http_headers.x-opencode-session="${randomUUID()}"`)
        env.LINGNET_CODEX_API_KEY = key
      } else if (harness === 'claude-code') {
        env.ANTHROPIC_BASE_URL = base
        env.ANTHROPIC_AUTH_TOKEN = key
        if (row.provider === 'opencode-go') env.ANTHROPIC_CUSTOM_HEADERS = `x-opencode-session: ${randomUUID()}`
      } else {
        env.DEEPSEEK_BASE_URL = base
        env.DEEPSEEK_API_KEY = key
      }
      return { wireModel, provider, env, args, modelProvider }
    } catch {
      signal.throwIfAborted()
      // The local endpoint may have returned a credential. Keep errors generic.
      throw new Error('model unavailable: 宿主供应暂不可用')
    }
  }
}
