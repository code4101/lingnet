import type { RouteModule, SessionRouteContext } from './plugin.ts'

/** 评论只处理 /api/sessions/{ai}/{id}/{item}/comments 下的子资源；鉴权、目标与旧版判断留在内核。 */
export const sessionCommentRoutes: RouteModule<SessionRouteContext> = {
  id: 'session-comments',
  async handle({ req, res, method, names, url, target, viewer, repo, send, jsonBody, labeled }) {
    const item = names[5]
    if (names[4] !== 'comments' || !item) return false
    const subject = labeled(item, 100)
    const commentId = names.length === 7 ? labeled(names[6], 100) : undefined
    if (method === 'GET' && names.length === 6) {
      const offset = Number(url.searchParams.get('offset') ?? '0')
      send(res, 200, repo.listComments(target, subject, offset, viewer))
      return true
    }
    if (method === 'GET' && commentId) {
      send(res, 200, repo.feedbackSnapshot(target, subject, commentId, viewer))
      return true
    }
    if ((method === 'POST' && names.length === 6) || (method === 'PUT' && commentId)) {
      const data = await jsonBody(req)
      const saved = repo.saveComment(target, subject, { remark: data?.remark, tag: data?.tag ?? '', feedback: data?.feedback }, commentId, viewer)
      send(res, saved ? 201 : 200, saved ?? { ok: true })
      return true
    }
    if (method === 'DELETE' && commentId) {
      repo.removeComment(target, subject, commentId, viewer)
      send(res, 200, { ok: true })
      return true
    }
    return false
  },
}
