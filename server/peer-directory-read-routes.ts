import type { ServerResponse } from 'node:http'
import type { PeerDirectory } from './peer-directory.ts'
import type { RouteModule } from './plugin.ts'

/** 节点通讯录的只读视图；可用性与授权门已由内核判断，写配置仍留内核。 */
export interface PeerDirectoryReadRouteContext {
  res: ServerResponse
  method: string
  names: readonly string[]
  directory: PeerDirectory
  node: { id: string; name: string }
  pairingUrl?: string
  canSendPath: boolean
  hasTaskArchive: boolean
  deviceView?: () => unknown
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerDirectoryReadRoutes: RouteModule<PeerDirectoryReadRouteContext> = {
  id: 'peer-directory-read',
  handle({ res, method, names, directory, node, pairingUrl, canSendPath, hasTaskArchive, deviceView, send }) {
    const id = names[2]
    if (method === 'GET' && names.length === 2) {
      send(res, 200, {
        local: { id: node.id, name: node.name, canExport: !!pairingUrl, canSendPath: canSendPath ? true : undefined },
        peers: directory.list(),
        taskArchive: hasTaskArchive ? true : undefined,
      })
      return true
    }
    if (method === 'GET' && names.length === 3 && id === 'device' && deviceView) {
      send(res, 200, deviceView())
      return true
    }
    return false
  },
}
