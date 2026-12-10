import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Viewer } from '../src/domain.ts'
import type { PeerInbox } from './peer-inbox.ts'
import { bearerValue } from './peer-identity.ts'
import type { PeerTransfers } from './peer-transfers.ts'
import type { RouteModule } from './plugin.ts'
import { ServiceError } from './service-error.ts'

/** 节点收件箱只读入口；宿主核验、收件箱实例与传输下载由内核提供。 */
export interface PeerInboxRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  url: URL
  viewer?: Viewer
  inbox?: PeerInbox
  transfers?: PeerTransfers
  hostVerified: boolean
  inboxAdmin?: (token?: string) => boolean
  send(res: ServerResponse, status: number, data: unknown): void
  download(res: ServerResponse, file: ReturnType<PeerTransfers['download']>): Promise<void>
}

export const peerInboxRoutes: RouteModule<PeerInboxRouteContext> = {
  id: 'peer-inbox',
  async handle({ req, res, method, names, url, viewer, inbox, transfers, hostVerified, inboxAdmin, send, download }) {
    if (names[1] !== 'peer-inbox' || method !== 'GET') return false
    const source = names.length === 2 ? inbox : names[2] === 'transfers' ? transfers : undefined
    if (!source || (!hostVerified && !inboxAdmin)) throw new ServiceError(404, '节点收件箱管理入口未启用')
    if (hostVerified ? !viewer?.superuser : !inboxAdmin?.(bearerValue(req.headers.authorization))) {
      throw new ServiceError(403, '缺少节点收件管理权限')
    }
    if (source === transfers && names.length === 5 && names[4] === 'download') {
      await download(res, transfers.download(names[3]!, true))
      return true
    }
    if (names.length !== 2 && names.length !== 3) throw new ServiceError(404, '节点收件箱接口不存在')
    const before = url.searchParams.get('before')
    if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) {
      throw new ServiceError(400, '节点收件分页参数无效')
    }
    send(res, 200, source.page(before === null ? undefined : Number(before)))
    return true
  },
}
