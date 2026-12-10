import type { openLegacyPeerTasks } from './legacy-peer-tasks.ts'
import { ServiceError } from './repository.ts'

type TaskArchive = Awaited<ReturnType<typeof openLegacyPeerTasks>>
const sessionKeys = ['id', 'local_device_id', 'peer_device_id', 'peer_name', 'peer_ref', 'requester_kind',
  'title', 'status', 'last_turn_id', 'created_at', 'updated_at']
const turnKeys = ['role', 'queue_task_id', 'id', 'session_id', 'requester', 'request_type', 'instruction', 'context',
  'status', 'stage', 'stage_label', 'heartbeat_at', 'result_report', 'error_message', 'created_at',
  'started_at', 'finished_at', 'updated_at', 'runtime', 'model']

const fields = (row: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map(key => [key, row[key]]))
export const publicPeerTaskTurn = (row: Record<string, unknown>) => fields(row, turnKeys)
const needsReview = (row: Record<string, unknown>) => row.status === 'pending' || row.status === 'running'
const archivedTurn = (row: Record<string, unknown>) => ({
  ...publicPeerTaskTurn(row), ...(needsReview(row) ? { archive_needs_review: true } : {}),
})

/** Serve historical identifiers on the peer protocol with the old public field set. */
export function readPeerTaskArchive(archive: TaskArchive, method: string, parts: string[], params: URLSearchParams) {
  if (method !== 'GET') throw new ServiceError(405, '节点任务归档为只读')
  const [resource, id] = parts
  if (resource === 'sessions' && parts.length === 1) {
    const limit = Number(params.get('limit') ?? '30')
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ServiceError(422, '节点会话数量须为 1 至 200')
    return { items: archive.list(limit).map(row => fields(row, sessionKeys)) }
  }
  if (resource === 'sessions' && parts.length === 2 && id) {
    const detail = archive.session(id)
    return { ...fields(detail, sessionKeys), turns: detail.turns.map(archivedTurn) }
  }
  if (resource === 'turns' && parts.length === 2 && id) {
    const requested = params.get('wait')
    const wait = Number(requested ?? '0')
    if (requested === '' || !Number.isFinite(wait) || wait < 0 || wait > 45) {
      throw new ServiceError(422, '轮次等待时间须为 0 至 45 秒')
    }
    const turn = archive.turn(id)
    if (wait > 0 && needsReview(turn)) throw new ServiceError(409, '此轮在迁移时尚未结束，需核对执行状态')
    return archivedTurn(turn)
  }
  throw new ServiceError(404, '节点任务归档接口不存在')
}
