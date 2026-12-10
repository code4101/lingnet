import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Repository } from './repository.ts'
import type { RouteModule, SessionRouteContext } from './plugin.ts'
import type { SessionRef } from '../src/domain.ts'

/** 备忘与摘录只做写入；读取随会话快照一起返回。 */
export type SessionNoteRouteContext = Pick<SessionRouteContext,
  'req' | 'res' | 'method' | 'names' | 'target' | 'viewer' | 'repo' | 'jsonBody' | 'labeled' | 'publish'> & {
  send(res: ServerResponse, status: number, data: unknown): void
}

export const sessionNoteRoutes: RouteModule<SessionNoteRouteContext> = {
  id: 'session-notes',
  async handle({ req, res, method, names, target, viewer, repo, send, jsonBody, labeled, publish }) {
    const part = names[4]
    const item = names[5]
    if (part === 'memos' && ((method === 'PUT' && item) || (method === 'POST' && !item))) {
      const memo = repo.saveMemo(target, labeled((await jsonBody(req))?.text, 20000), item, viewer)
      publish(target)
      send(res, 200, memo)
      return true
    }
    if (part === 'excerpts' && item && method === 'PUT') {
      const excerpt = repo.saveExcerpt(target, item, labeled((await jsonBody(req))?.text, 200000), viewer)
      publish(target)
      send(res, 200, excerpt)
      return true
    }
    if (item && method === 'DELETE' && (part === 'memos' || part === 'excerpts')) {
      if (part === 'memos') repo.removeMemo(target, item, viewer)
      else repo.removeExcerpt(target, item, viewer)
      publish(target)
      send(res, 200, { ok: true })
      return true
    }
    return false
  },
}
