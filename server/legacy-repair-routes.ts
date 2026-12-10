import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionRef, Viewer } from '../src/domain.ts'
import { captureLegacyAgentRepair, captureLegacyCodexArchives } from './legacy-stage.ts'
import { bearerValue } from './peer-identity.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'

/** 宿主接管后的旧归档与子代理补迁；接管凭据与停派状态由内核提供。 */
export interface LegacyRepairRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  pathname: string
  viewer?: Viewer
  launcherVerified: boolean
  verifier?: string
  repo: Repository
  closing: boolean
  holding(): boolean
  publish(target: SessionRef, event: { type: 'activity' }): void
  broadcast(event: { type: 'catalog' }): void
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const legacyRepairRoutes: RouteModule<LegacyRepairRouteContext> = {
  id: 'legacy-repair',
  async handle({ req, res, method, pathname, viewer, launcherVerified, verifier, repo, closing, holding, publish, broadcast, jsonBody, send }) {
    if (method !== 'POST' || !launcherVerified || !verifier) return false
    const token = bearerValue(req.headers.authorization)
    if (pathname === '/api/runtime/legacy-codex-archives') {
      if (!viewer?.superuser || !token) throw new ServiceError(403, '补迁旧归档需要宿主管理员授权')
      const data = await jsonBody(req)
      const repair = await captureLegacyCodexArchives(new URL(verifier).origin, token, viewer.id, data?.ids)
      if (closing || holding()) throw new ServiceError(503, '工作区正在停派，请稍后补迁')
      const result = repo.installLegacyCodexArchives(repair)
      if (result.imported) broadcast({ type: 'catalog' })
      send(res, 200, result)
      return true
    }
    if (pathname === '/api/runtime/legacy-agent-history') {
      if (!viewer?.superuser || !token) throw new ServiceError(403, '补迁子代理需要宿主管理员授权')
      const data = await jsonBody(req)
      const repairs = await captureLegacyAgentRepair(new URL(verifier).origin, token, viewer.id, data?.sessions)
      if (closing || holding()) throw new ServiceError(503, '工作区正在停派，请稍后补迁')
      const result = repo.installLegacyAgentHistory(repairs)
      for (const session of result.updated) publish(session, { type: 'activity' })
      send(res, 200, { observed: repairs.length, sessions: result.updated.length, agents: result.agents })
      return true
    }
    return false
  },
}
