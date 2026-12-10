import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionRef, Viewer } from '../src/domain.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'
import type { LocalDocuments, SessionDocuments } from './session-documents.ts'

/** 会话文件只处理 /api/sessions/{ai}/{id}/documents 下的子资源；访问控制与文件打开由内核提供。 */
export interface DocumentRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  url: URL
  item?: string
  target: SessionRef
  viewer?: Viewer
  repo: Repository
  key: string
  readOnly: boolean
  documents(viewer?: Viewer): { local: LocalDocuments; records: SessionDocuments; owner: string }
  deliver(res: ServerResponse, file: Awaited<ReturnType<LocalDocuments['open']>>): Promise<void>
  send(res: ServerResponse, status: number, data: unknown): void
  jsonBody(req: IncomingMessage): Promise<any>
}

export const documentRoutes: RouteModule<DocumentRouteContext> = {
  id: 'session-documents',
  async handle({ req, res, method, names, url, item, target, viewer, repo, key, readOnly, documents, deliver, send, jsonBody }) {
    if (names[4] !== 'documents') return false
    const { local, records, owner } = documents(viewer)
    repo.requireSessionRole(target, 'read', viewer)
    if (readOnly && method !== 'GET') throw new ServiceError(405, '会话文件预演为只读')
    if (names.length === 5 && method === 'GET') {
      send(res, 200, records.list(key, owner))
      return true
    }
    if (names.length === 5 && method === 'POST') {
      const data = await jsonBody(req)
      if (data?.kind !== 'file' && data?.kind !== 'directory') throw new ServiceError(422, '会话文件类型无效')
      const document = await local.document(data.path, data.kind)
      send(res, 200, records.save(key, owner, document))
      return true
    }
    const path = url.searchParams.get('path')
    if (!path || path.length > 4096) throw new ServiceError(400, '会话文件路径无效')
    if (names.length === 5 && method === 'DELETE') {
      records.remove(key, owner, path)
      send(res, 200, { ok: true })
      return true
    }
    if (names.length === 6 && item === 'download' && method === 'GET') {
      if (!records.hasFile(key, owner, path)) throw new ServiceError(404, '此文件未收录进会话')
      await deliver(res, await local.open(path))
      return true
    }
    throw new ServiceError(405, '会话文件不支持此操作')
  },
}
