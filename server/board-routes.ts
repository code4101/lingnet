import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionRef, Viewer } from '../src/domain.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'
import type { SessionBoards } from './session-board.ts'

/** 画板是会话子资源：内容是工作目录里的 Markdown，启用标记决定运行上下文是否带画板 skill。 */
export interface BoardRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  target: SessionRef
  viewer?: Viewer
  repo: Repository
  boards: SessionBoards
  cwd(target: SessionRef): string
  readOnly: boolean
  send(res: ServerResponse, status: number, data: unknown): void
  jsonBody(req: IncomingMessage): Promise<any>
}

export const boardRoutes: RouteModule<BoardRouteContext> = {
  id: 'session-board',
  async handle({ req, res, method, names, target, viewer, repo, boards, cwd, readOnly, send, jsonBody }) {
    if (names[4] !== 'board') return false
    if (names.length !== 5) throw new ServiceError(404, '画板不支持此子路径')
    repo.requireSessionRole(target, method === 'GET' ? 'read' : 'edit', viewer)
    if (readOnly && method !== 'GET') throw new ServiceError(405, '画板在当前工作区为只读')
    if (method === 'GET') {
      send(res, 200, await boards.state(target, cwd(target)))
      return true
    }
    if (method !== 'PUT') throw new ServiceError(405, '画板不支持此操作')
    const data = await jsonBody(req)
    if (typeof data?.enabled === 'boolean') {
      send(res, 200, await boards.configure(target, cwd(target), data.enabled))
      return true
    }
    if (typeof data?.content === 'string') {
      if (data.baseRevision !== undefined && typeof data.baseRevision !== 'string') throw new ServiceError(422, '画板版本无效')
      send(res, 200, await boards.save(target, cwd(target), data.content, data.baseRevision ?? '', data.force === true))
      return true
    }
    throw new ServiceError(422, '画板请求无效')
  },
}
