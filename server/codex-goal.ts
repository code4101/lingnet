import { goalStatuses, type GoalAction, type GoalStatus, type ThreadGoal } from '../src/goal.ts'
import { catalogObject, withCatalogProcess } from './catalog-process.ts'
import { ServiceError } from './service-error.ts'

type Row = Record<string, unknown>
type Request = (method: string, params: Row) => Promise<Row>
export type GoalControl = (action?: GoalAction) => Promise<ThreadGoal | null>

function parseGoal(response: Row, threadId: string): ThreadGoal | null {
  if (response.goal === null) return null
  const { objective, status, tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt, threadId: returned } = catalogObject(response.goal)
  const numeric = (field: unknown): field is number => typeof field === 'number' && Number.isSafeInteger(field) && field >= 0
  if (returned !== threadId || typeof objective !== 'string' || !objective.trim() || objective.length > 64_000 ||
    typeof status !== 'string' || !goalStatuses.includes(status as GoalStatus) ||
    (tokenBudget !== null && !numeric(tokenBudget)) || !numeric(tokensUsed) || !numeric(timeUsedSeconds) || !numeric(createdAt) || !numeric(updatedAt)) {
    throw new ServiceError(502, 'Codex 返回的目标数据与当前线程不符')
  }
  return { threadId, objective, status: status as GoalStatus, tokenBudget, tokensUsed, timeUsedSeconds, createdAt, updatedAt }
}

export function codexGoalControl(request: Request, threadId: string): GoalControl {
  return async action => {
    const params = { threadId }
    if (action === 'clear') {
      const response = await request('thread/goal/clear', { ...params, origin: 'user' })
      if (typeof response.cleared !== 'boolean') throw new ServiceError(502, 'Codex 未确认目标清除结果')
      return null
    }
    const current = parseGoal(await request('thread/goal/get', params), threadId)
    if (!action || !current) return current
    if (current.status === 'complete') throw new ServiceError(409, '目标已完成，可以清除目标')
    const status = action === 'pause' ? 'paused' : 'active'
    if (current.status === status) return current
    const changed = parseGoal(await request('thread/goal/set', { ...params, origin: 'user', status }), threadId)
    if (changed?.status !== status) throw new ServiceError(502, 'Codex 未确认目标状态变更')
    return changed
  }
}

/** Access persisted goal state without resuming the thread or sending a turn. */
export async function storedCodexGoal(executable: string, home: string, env: NodeJS.ProcessEnv, threadId: string, action: GoalAction | undefined,
  signal: AbortSignal, supplierArgs: string[] = []) {
  return withCatalogProcess(executable, home, env, ['app-server', '--listen', 'stdio://', '-c', 'features.goals=true',
    '-c', 'features.plugins=false', '-c', 'features.plugin_discovery_prefetch=false', '-c', 'check_for_update_on_startup=false',
    ...supplierArgs],
  AbortSignal.any([signal, AbortSignal.timeout(12_000)]), async (write, read) => {
    let counter = 0
    async function request(method: string, params: Row) {
      const id = ++counter
      write({ id, method, params })
      for (;;) {
        const message = await read()
        if (message.id !== id || message.method) continue
        if (message.error || !message.result) throw new ServiceError(502, 'Codex 目标接口暂不可用')
        return catalogObject(message.result)
      }
    }
    await request('initialize', { clientInfo: { name: 'lingnet', version: '2' }, capabilities: { experimentalApi: true } })
    write({ method: 'initialized' })
    return codexGoalControl(request, threadId)(action)
  })
}
