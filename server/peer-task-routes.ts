import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PeerDirectory } from './peer-directory.ts'
import type { RouteModule } from './plugin.ts'

/** 节点任务子资源；通讯录授权门已由内核判断，回收站与文件传输不在此模块。 */
export interface PeerTaskRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  directory: PeerDirectory
  nodeName: string
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerTaskRoutes: RouteModule<PeerTaskRouteContext> = {
  id: 'peer-tasks',
  async handle({ req, res, method, names, directory, nodeName, jsonBody, send }) {
    const id = names[2]
    if (!id || names[3] !== 'tasks') return false
    if (names.length === 4 && method === 'GET') {
      send(res, 200, await directory.listTasks(id))
      return true
    }
    if (names.length === 4 && method === 'POST') {
      send(res, 200, await directory.submitTask(id, await jsonBody(req), nodeName))
      return true
    }
    if (names.length === 6 && names[4] === 'sessions' && method === 'GET') {
      send(res, 200, await directory.readTaskSession(id, names[5]!))
      return true
    }
    if (names.length === 7 && names[4] === 'turns' && names[6] === 'cancel' && method === 'POST') {
      send(res, 200, await directory.cancelTask(id, names[5]!))
      return true
    }
    return false
  },
}
