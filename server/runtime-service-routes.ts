import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Viewer } from '../src/domain.ts'
import type { RouteModule } from './plugin.ts'
import { ServiceError } from './service-error.ts'

/** 宿主托管下的灵网服务状态与重启；权限门与启动器能力由内核提供。 */
export interface RuntimeServiceRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  pathname: string
  viewer?: Viewer
  managedRestart: boolean
  hostVerified: boolean
  launcherVerified: boolean
  serviceStatus(currentWrite?: number): unknown
  requestServiceRestart(data: unknown, reloadLauncher?: boolean): number
  permitsLocalOperator(req: IncomingMessage, filename: string): Promise<boolean>
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const runtimeServiceRoutes: RouteModule<RuntimeServiceRouteContext> = {
  id: 'runtime-service',
  async handle({ req, res, method, pathname, viewer, managedRestart, hostVerified, launcherVerified, serviceStatus,
    requestServiceRestart, permitsLocalOperator, jsonBody, send }) {
    if (pathname !== '/api/runtime/service' && pathname !== '/api/runtime/service/restart' &&
        pathname !== '/api/runtime/service/reload-launcher') return false
    if (!managedRestart || !hostVerified) throw new ServiceError(404, '宿主托管重启未启用')
    if (!viewer?.superuser) throw new ServiceError(403, '只有宿主管理员可以管理灵网服务')
    if (pathname === '/api/runtime/service' && method === 'GET') {
      send(res, 200, serviceStatus())
      return true
    }
    if (pathname === '/api/runtime/service/restart' && method === 'POST') {
      send(res, requestServiceRestart(await jsonBody(req)), serviceStatus(1))
      return true
    }
    if (pathname === '/api/runtime/service/reload-launcher' && method === 'POST') {
      if (!launcherVerified) throw new ServiceError(404, '当前服务未接入 CodeYun 启动器')
      if (!await permitsLocalOperator(req, '.launcher-reload-token')) throw new ServiceError(404, '接口不存在')
      send(res, requestServiceRestart(await jsonBody(req), true), serviceStatus(1))
      return true
    }
    throw new ServiceError(405, '灵网服务状态仅支持读取，重启仅支持提交')
  },
}
