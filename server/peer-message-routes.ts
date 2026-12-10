import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PeerMessages } from './peer-messages.ts'
import type { PeerTransfers } from './peer-transfers.ts'
import type { RouteModule } from './plugin.ts'
import { ServiceError } from './service-error.ts'

/** 节点消息路由；可用性与授权门已由内核先行判断，这里只处理消息子资源。 */
export interface PeerMessageRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  url: URL
  peerProbe: boolean
  threads(): readonly { key: string }[]
  messages: PeerMessages
  transfers: PeerTransfers
  download(res: ServerResponse, file: ReturnType<PeerTransfers['download']>): Promise<void>
  canReveal: boolean
  reveal(action: string, file: ReturnType<PeerTransfers['download']>): Promise<unknown>
  present(res: ServerResponse): void
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerMessageRoutes: RouteModule<PeerMessageRouteContext> = {
  id: 'peer-messages',
  async handle({ req, res, method, names, url, peerProbe, threads, messages, transfers, download, canReveal, reveal, present, send }) {
    const [, , id, action] = names
    if (method === 'GET' && names.length === 2) {
      send(res, 200, threads())
      return true
    }
    if (peerProbe && id && threads().some(thread => thread.key === id)) {
      present(res)
      return true
    }
    if (method === 'GET' && id && names.length === 3) {
      send(res, 200, messages.page(id, url.searchParams.get('before') ?? undefined, canReveal))
      return true
    }
    if (method === 'POST' && id && action === 'read' && names.length === 4) {
      send(res, 200, messages.markRead(id))
      return true
    }
    if (method === 'GET' && id === 'files' && action && names.length === 4) {
      await download(res, transfers.download(action))
      return true
    }
    if (method === 'POST' && id === 'files' && action && names[4] === 'reveal' && names.length === 5 && canReveal) {
      if (Number(req.headers['content-length'] ?? 0) || req.headers['transfer-encoding']) {
        throw new ServiceError(400, '文件定位仅接受消息编号')
      }
      send(res, 200, await reveal(action, transfers.download(action)))
      return true
    }
    throw new ServiceError(404, '节点消息接口不存在')
  },
}
