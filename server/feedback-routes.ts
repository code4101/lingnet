import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { harnesses, type Harness, type Viewer } from '../src/domain.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'

/** 反馈集合是顶层资源，不需要会话目标；查询校验与导出格式留在模块内。 */
export interface FeedbackRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  url: URL
  viewer?: Viewer
  repo: Repository
  send(res: ServerResponse, status: number, data: unknown): void
  jsonBody(req: IncomingMessage): Promise<any>
  legacy: boolean
}

export const feedbackRoutes: RouteModule<FeedbackRouteContext> = {
  id: 'feedback',
  async handle({ req, res, method, names, url, viewer, repo, send, jsonBody, legacy }) {
    if (legacy || names[1] !== 'collection') return false
    if (names.length === 3 && names[2] === 'taxonomy' && method === 'GET') {
      send(res, 200, repo.feedbackTaxonomy(viewer))
      return true
    }
    if (names[2] === 'categories' && ((names.length === 3 && method === 'POST') || (names.length === 4 && method === 'PATCH'))) {
      const payload = await jsonBody(req)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ServiceError(400, '反馈类别字段无效')
      send(res, method === 'POST' ? 201 : 200, repo.saveFeedbackCategory(names[3], payload, viewer))
      return true
    }
    if (names.length === 4 && names[2] === 'tags' && names[3] === 'rename' && method === 'POST') {
      const data = await jsonBody(req)
      send(res, 200, repo.renameFeedbackTag(data?.old, data?.new, viewer))
      return true
    }
    const exportFeedback = names.length === 3 && names[2] === 'export'
    if (method !== 'GET' || (names.length !== 2 && !exportFeedback)) return false
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const kind = url.searchParams.get('kind') || undefined
    const runner = url.searchParams.get('ai') || undefined
    const role = url.searchParams.get('role') || undefined
    const tag = url.searchParams.get('tag')?.trim()
    const q = url.searchParams.get('q')?.trim()
    const category = url.searchParams.get('category')?.trim()
    if ((kind !== undefined && kind !== 'comment' && kind !== 'favorite') || (runner && !harnesses.includes(runner as Harness)) ||
      (role !== undefined && role !== 'user' && role !== 'assistant') || (tag && (tag.length > 80 || /[,，、]/.test(tag))) ||
      (q && q.length > 200) || (category && category.length > 120)) throw new ServiceError(400, '评论收藏筛选无效')
    const query = { kind, ai: runner as Harness | undefined, role, tag, q, category } as const
    if (exportFeedback) {
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': 'attachment; filename="lingnet-feedback.jsonl"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      await pipeline(Readable.from(repo.exportFeedback(query, viewer)), res)
      return true
    }
    send(res, 200, repo.listCollection(query, offset, viewer))
    return true
  },
}
