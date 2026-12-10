import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GoalPermission, Repository } from './repository.ts'
import type { SessionRef, Viewer } from '../src/domain.ts'

/** 会话子资源路由拿到的内核能力；模块只处理自己的子资源，不重复解析路径或鉴权。 */
export interface SessionRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  url: URL
  target: SessionRef
  viewer?: Viewer
  repo: Repository
  send(res: ServerResponse, status: number, data: unknown): void
  jsonBody(req: IncomingMessage): Promise<any>
  labeled(value: unknown, max: number): string
  publish(target: SessionRef): void
  drain(): void
  automationPermission(target: SessionRef, viewer?: Viewer): GoalPermission | undefined
}

/** 先建立最小的路由模块边界：命中后自行读写响应，返回是否已处理。 */
export interface RouteModule<Context> {
  readonly id: string
  handle(context: Context): boolean | Promise<boolean>
}
