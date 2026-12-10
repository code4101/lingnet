import type { ServerResponse } from 'node:http'
import type { Viewer } from '../src/domain.ts'
import type { openLegacyPeerTasks } from './legacy-peer-tasks.ts'
import { taskSession, taskTurn } from './peer-directory.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'

type TaskArchive = Awaited<ReturnType<typeof openLegacyPeerTasks>>

/** 旧版节点任务归档只读视图；通讯录授权门仍由内核先行判断。 */
export interface PeerTaskArchiveRouteContext {
  res: ServerResponse
  method: string
  names: readonly string[]
  viewer?: Viewer
  repo: Repository
  archive?: TaskArchive
  send(res: ServerResponse, status: number, data: unknown): void
}

export const peerTaskArchiveRoutes: RouteModule<PeerTaskArchiveRouteContext> = {
  id: 'peer-task-archive',
  handle({ res, method, names, viewer, repo, archive, send }) {
    const [, , id, action] = names
    if (names[1] !== 'peer-directory' || id !== 'task-archive') return false
    if (!archive) throw new ServiceError(404, '旧版任务归档未启用')
    if (method !== 'GET') throw new ServiceError(405, '旧版节点任务归档为只读')
    if (names.length === 3) {
      send(res, 200, archive.list().map(taskSession))
      return true
    }
    if (names.length === 4 && action) {
      const detail = archive.session(action)
      const webSessions = viewer ? repo.peerTaskWebSessions(detail.id, viewer) : []
      send(res, 200, {
        ...taskSession(detail),
        turns: detail.turns.map(taskTurn),
        ...(webSessions.length ? { webSessions } : {}),
      })
      return true
    }
    throw new ServiceError(404, '旧版节点任务归档接口不存在')
  },
}
