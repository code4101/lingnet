import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Viewer } from '../src/domain.ts'
import type { LegacyPeerArchive } from './legacy-peer-history.ts'
import { settledLegacyPeerHistory } from './legacy-peer-task-takeover.ts'
import { bearerValue } from './peer-identity.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'

type LegacyPeerTasks = Parameters<typeof settledLegacyPeerHistory>[0]

/** 节点侧旧归档与任务历史补迁；归档落库与内存替换由内核闭包完成。 */
export interface LegacyPeerRepairRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  pathname: string
  viewer?: Viewer
  launcherVerified: boolean
  splitPeerTransport: boolean
  nodeId?: string
  archive?: LegacyPeerTasks
  repo: Repository
  ensurePeerArchive(token: string, viewerId: string): Promise<LegacyPeerArchive>
  broadcast(event: { type: 'catalog' }): void
  send(res: ServerResponse, status: number, data: unknown): void
}

export const legacyPeerRepairRoutes: RouteModule<LegacyPeerRepairRouteContext> = {
  id: 'legacy-peer-repair',
  async handle({ req, res, method, pathname, viewer, launcherVerified, splitPeerTransport, nodeId, archive, repo,
    ensurePeerArchive, broadcast, send }) {
    if (method !== 'POST' || !launcherVerified) return false
    if (pathname === '/api/runtime/legacy-peer-archive' && !nodeId) {
      const token = bearerValue(req.headers.authorization)
      if (!viewer?.superuser || !token) throw new ServiceError(403, '补迁节点历史需要宿主管理员授权')
      const installed = await ensurePeerArchive(token, viewer.id)
      const { nodeId: _node, sourceSha256: _source, ...counts } = installed.proof
      send(res, 200, { ...counts, threads: installed.threads.length })
      return true
    }
    if (pathname === '/api/runtime/legacy-peer-task-history' && splitPeerTransport && nodeId && archive) {
      if (!viewer?.superuser) throw new ServiceError(403, '补迁节点任务需要宿主管理员授权')
      const plan = settledLegacyPeerHistory(archive, nodeId)
      const result = repo.installLegacyPeerTaskHistory(plan.sourceSha256, plan.sessions)
      if (result.sessions) broadcast({ type: 'catalog' })
      send(res, 200, result)
      return true
    }
    return false
  },
}
