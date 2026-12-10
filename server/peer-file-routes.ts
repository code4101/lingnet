import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Viewer } from '../src/domain.ts'
import type { PeerDirectory } from './peer-directory.ts'
import type { PeerTransfers } from './peer-transfers.ts'
import type { RouteModule } from './plugin.ts'
import { ServiceError } from './service-error.ts'
import type { LocalDocuments } from './session-documents.ts'

/** 节点文件传输子资源；通讯录授权门已由内核判断，本地文件能力与分块限长由内核提供。 */
export interface PeerFileRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  viewer?: Viewer
  directory: PeerDirectory
  nodeName: string
  transfers: PeerTransfers
  documents(viewer?: Viewer): LocalDocuments
  chunkBytes: number
  body(req: IncomingMessage, limit: number): Promise<Buffer>
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerFileRoutes: RouteModule<PeerFileRouteContext> = {
  id: 'peer-files',
  async handle({ req, res, method, names, viewer, directory, nodeName, transfers, documents, chunkBytes, body, jsonBody, send }) {
    const id = names[2]
    if (!id || names[3] !== 'files') return false
    const [, , , , transfer, operation, offset] = names
    if (transfer && operation === 'fetch' && names.length === 6) {
      if (method === 'POST') {
        send(res, 200, await directory.fetchChatFile(id, transfer, await jsonBody(req), transfers))
        return true
      }
      if (method === 'DELETE') {
        send(res, 200, directory.cancelChatFetch(id, transfer, await jsonBody(req), transfers))
        return true
      }
    }
    if (transfer && operation === 'local' && names.length === 6 && method === 'POST') {
      send(res, 200, await directory.sendChatPath(id, transfer, await jsonBody(req), nodeName, transfers, documents(viewer)))
      return true
    }
    const file = directory.chatUpload(id, nodeName, transfers)
    if (names.length === 4 && method === 'POST') {
      send(res, 201, file.offer(await jsonBody(req)))
      return true
    }
    if (transfer && names.length === 5 && method === 'DELETE') {
      send(res, 200, file.cancel(transfer))
      return true
    }
    if (transfer && operation === 'complete' && names.length === 6 && method === 'POST') {
      send(res, 200, await file.complete(transfer))
      return true
    }
    if (transfer && operation === 'chunks' && offset && /^\d+$/.test(offset) && names.length === 7 && method === 'PUT') {
      if (Number(req.headers['content-length']) > chunkBytes) throw new ServiceError(413, '文件块过大')
      send(res, 200, file.chunk(transfer, Number(offset), await body(req, chunkBytes)))
      return true
    }
    return false
  },
}
