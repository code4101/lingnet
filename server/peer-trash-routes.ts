import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PeerDirectory } from './peer-directory.ts'
import type { RouteModule } from './plugin.ts'
import { ServiceError } from './service-error.ts'

/** 节点回收站子资源；通讯录授权门已由内核判断，文件传输不在此模块。 */
export interface PeerTrashRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  directory: PeerDirectory
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerTrashRoutes: RouteModule<PeerTrashRouteContext> = {
  id: 'peer-trash',
  async handle({ req, res, method, names, directory, jsonBody, send }) {
    const id = names[2]
    if (!id || names[3] !== 'trash') return false
    if (names.length === 4 && method === 'GET') {
      send(res, 200, await directory.fileTrash(id))
      return true
    }
    if (names.length === 4 && method === 'POST') {
      const data = await jsonBody(req)
      if (typeof data?.path !== 'string' || !data.path.trim() || data.path.length > 4096 || data.path.includes('\0')) {
        throw new ServiceError(400, '需要对端文件的绝对路径')
      }
      send(res, 200, await directory.fileTrash(id, { move: data.path }))
      return true
    }
    if (names.length === 6 && method === 'POST' && names[5] === 'restore') {
      send(res, 200, await directory.fileTrash(id, { restore: names[4]! }))
      return true
    }
    return false
  },
}
