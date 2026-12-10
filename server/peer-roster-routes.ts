import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PeerDirectory } from './peer-directory.ts'
import type { RouteModule } from './plugin.ts'

/** 节点通讯录的增删改与导入；设备配置、token 与配对仍由内核处理。 */
export interface PeerRosterRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  directory: PeerDirectory
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerRosterRoutes: RouteModule<PeerRosterRouteContext> = {
  id: 'peer-roster',
  async handle({ req, res, method, names, directory, jsonBody, send }) {
    const id = names[2]
    if (names.length === 2 && method === 'POST') {
      send(res, 201, await directory.add(await jsonBody(req)))
      return true
    }
    if (names.length === 3 && id === 'import' && method === 'POST') {
      send(res, 200, await directory.import((await jsonBody(req))?.config))
      return true
    }
    if (names.length === 3 && id && method === 'PUT') {
      send(res, 200, await directory.update(id, await jsonBody(req)))
      return true
    }
    if (names.length === 3 && id && method === 'DELETE') {
      send(res, 200, directory.remove(id))
      return true
    }
    return false
  },
}
