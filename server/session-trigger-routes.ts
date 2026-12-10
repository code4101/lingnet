import type { RouteModule, SessionRouteContext } from './plugin.ts'
import { ServiceError } from './service-error.ts'

/** 循环任务只处理 /api/sessions/{ai}/{id}/triggers 下的子资源；鉴权与目标解析留在内核。 */
export const sessionTriggerRoutes: RouteModule<SessionRouteContext> = {
  id: 'session-triggers',
  async handle({ req, res, method, names, target, viewer, repo, send, jsonBody, labeled, publish, drain, automationPermission }) {
    if (method === 'GET' && names.length === 5) {
      send(res, 200, repo.sessionTriggers(target, viewer))
      return true
    }
    const name = labeled(names[5], 160)
    if (method === 'PUT' && names.length === 6) {
      const rule = repo.saveSessionTrigger(target, name, await jsonBody(req), viewer, undefined,
        automationPermission(target, viewer))
      publish(target)
      void drain()
      send(res, 200, rule)
      return true
    }
    if (method === 'DELETE' && names.length === 6) {
      repo.removeSessionTrigger(target, name, viewer)
      publish(target)
      void drain()
      send(res, 200, { ok: true })
      return true
    }
    if (method === 'PUT' && names.length === 7 && names[6] === 'next-time') {
      const data = await jsonBody(req)
      const rule = repo.planSessionTrigger(target, name, data?.next_time, data?.expected_revision, viewer)
      publish(target)
      void drain()
      send(res, 200, rule)
      return true
    }
    if (method === 'POST' && names.length === 7 && names[6] === 'wake') {
      const data = await jsonBody(req)
      const result = repo.wakeSessionTrigger(target, name, data?.reason, viewer)
      if (result.state === 'queued') { publish(target); void drain() }
      send(res, 200, result)
      return true
    }
    throw new ServiceError(405, '触发规则接口不支持此操作')
  },
}
