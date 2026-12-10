import type { IncomingHttpHeaders } from 'node:http'
import { nativeAttachmentSizes } from '../src/attachments.ts'
import type { SessionRef, Viewer } from '../src/domain.ts'
import { ServiceError } from './service-error.ts'
import { terminalImages } from './terminal-images.ts'
import type { TerminalOutbox } from './terminal-outbox.ts'
import { legacyTerminalDigest, legacyTerminalImageTag, legacyTerminalImageText } from './legacy-terminal-payload.ts'

type LegacyImage = { path: string; name: string; size: number; media_type: string; tag: string }
type Input = { owner: string; text: string; steer: boolean; replay: boolean; attachments: LegacyImage[] }
const invalid = () => new ServiceError(422, '旧终端暂存内容无法核对')

function handoffInput(raw: unknown): Input {
  const body = raw as Partial<Input> | null
  if (!body || typeof body.owner !== 'string' || typeof body.text !== 'string' || body.text.length > 200_000 ||
    typeof body.steer !== 'boolean' || typeof body.replay !== 'boolean' ||
    !Array.isArray(body.attachments) || body.attachments.length > 20) throw invalid()
  const attachments = body.attachments.map(file => {
    if (!file || typeof file.path !== 'string' || !file.path || file.path.length > 4096 ||
        typeof file.name !== 'string' || !file.name || file.name.length > 240 || !Number.isSafeInteger(file.size) || file.size < 0 ||
        typeof file.media_type !== 'string' || !file.media_type || file.media_type.length > 100 ||
        typeof file.tag !== 'string' || file.tag.length > 20 || !legacyTerminalImageTag.test(file.tag)) throw invalid()
    return file
  })
  return { owner: body.owner, text: body.text.trim(), steer: body.steer, replay: body.replay, attachments }
}

export class LegacyTerminalHandoff {
  private readonly host: URL
  private readonly resolveTab: (source: string) => Promise<SessionRef | undefined>
  private readonly outbox?: TerminalOutbox

  constructor(host: URL, resolveTab: (source: string) => Promise<SessionRef | undefined>, outbox?: TerminalOutbox) {
    if (host.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(host.hostname) || host.username || host.password) {
      throw new Error('旧终端交接必须通过本机宿主')
    }
    this.host = host
    this.resolveTab = resolveTab
    this.outbox = outbox
  }

  private async original(path: string, headers: Headers) {
    try { return await fetch(new URL(path, this.host), { headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000) }) }
    catch { throw new ServiceError(503, '一代终端交接暂不可用') }
  }

  private async sourceProof(path: string, headers: Headers) {
    const receipt = await this.original(path, headers)
    if (!receipt.ok) {
      await receipt.body?.cancel()
      if (receipt.status === 401 || receipt.status === 403) throw new ServiceError(receipt.status, '旧终端账号核验失败')
      throw new ServiceError(503, '暂时无法核对一代终端发件箱')
    }
    const evidence = await receipt.json().catch(() => undefined)
    if (evidence?.state === 'retired') return { state: 'retired' } as const
    if (evidence?.state === 'held' || evidence?.state === 'conflict') throw new ServiceError(409, '一代终端待发消息需核对')
    const fence = receipt.headers.get('X-LingNet-Terminal-Fence')
    const paused = evidence?.paused
    if (evidence?.state !== 'ready' || typeof paused !== 'boolean' || !fence || !/^[a-f0-9]{64}$/.test(fence)) {
      throw new ServiceError(503, '旧终端停写回执无法核对')
    }
    return { state: 'ready', fence, paused } as const
  }

  async submit(source: string, item: string, raw: unknown, viewer: Viewer, credentials: IncomingHttpHeaders, current: () => boolean) {
    const input = handoffInput(raw)
    if (input.owner !== viewer.id) throw new ServiceError(401, '当前账号和待发消息所属账号不同')
    const digest = legacyTerminalDigest(input.text, input.steer, input.attachments)
    const proof = { owner: viewer.id, source, digest }
    if (this.outbox?.browserReceipt(item, proof)) return { state: 'queued' as const }
    if (viewer.superuser && this.outbox?.importedBrowserReceipt(item, source, digest)) return { state: 'queued' as const }
    const headers = new Headers()
    if (credentials.authorization) headers.set('authorization', credentials.authorization)
    if (credentials.cookie) headers.set('cookie', credentials.cookie)
    const receipt = `/api/lingnet/admin/outbox/claude-code/${source}/terminal-handoff/${item}?digest=${digest}`
    const evidence = await this.sourceProof(receipt, headers)
    if (evidence.state === 'retired') return evidence
    if (!input.replay) throw new ServiceError(409, '旧终端未决输入需核对')
    if (!viewer.superuser || !this.outbox) throw new ServiceError(409, '暂缺可控的原终端')
    const target = await this.resolveTab(source)
    if (!target) throw new ServiceError(409, '原终端标签无法核对')
    const { attachments } = input
    const text = legacyTerminalImageText(input.text, attachments)
    try { nativeAttachmentSizes(attachments) }
    catch { throw invalid() }
    const images = []
    for (const file of attachments) {
      const response = await this.original('/api/lingnet/admin/chat/uploads/file?' + new URLSearchParams({ path: file.path }), headers)
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new ServiceError(response.status >= 500 ? 503 : 422, '旧终端附件无法读取')
      }
      const chunks: Uint8Array[] = []
      let size = 0
      const reader = response.body.getReader()
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          size += next.value.length
          if (size > file.size) throw invalid()
          chunks.push(next.value)
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
      if (size !== file.size) throw invalid()
      images.push({ name: file.name, type: file.media_type, bytes: Buffer.concat(chunks, size) })
    }
    const [confirmed, refreshed] = await Promise.all([this.resolveTab(source), this.sourceProof(receipt, headers)])
    if (confirmed?.id !== target.id || confirmed.ai !== target.ai) throw new ServiceError(409, '原终端标签已变化')
    if (refreshed.state !== 'ready' || refreshed.fence !== evidence.fence || refreshed.paused !== evidence.paused) {
      throw new ServiceError(503, '一代终端停写状态已变化，请重试')
    }
    if (!current()) throw new ServiceError(503, '终端派发正在停写')
    this.outbox.enqueue(target, item, text, terminalImages(images), { ...proof, paused: evidence.paused }, input.steer)
    return { state: 'queued' as const }
  }
}
