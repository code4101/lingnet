import type { MessageUsage } from '../src/domain.ts'
import type { RunResult } from './harness.ts'
import { effortUnavailable, modelUnavailable, quotaUnavailable } from './runtime-model.ts'

export interface NativeAttempt {
  nativeId?: string
  priorUsage?: MessageUsage
  phase: 'original' | 'handoff' | 'supplier' | 'migration'
  accepted: boolean
  retries: number
  generation: number
  dueAt: number
  context?: string
  progress?: string
  final?: RunResult
  finalAt?: number
  /** login 表示供应账号授权失效；它不是模型问题，需要整会话切换供应后才能恢复。 */
  modelBlocked?: 'model' | 'quota' | 'login'
  channel?: string | null
  toolApprovals?: boolean
  restoreQueuedGuidance?: boolean
  hostedCheckpoint?: { home: string; user?: string; finalExists?: boolean }
}

export const initialAttempt = (thread?: { nativeId: string; priorUsage?: MessageUsage }): NativeAttempt =>
  ({ ...thread, phase: 'original', accepted: false, retries: 0, generation: 0, dueAt: 0 })

export const contextLost = /not persisted when store|items? with id .*not found|previous[_ ]response_id.*(?:not found|does not exist)|response item.*(?:not found|does not exist)|user-supplied input item IDs|persisted-item lookup|no (?:conversation|session) found|session (?:.* )?not found|no longer configured/i
export const codexLoginExpired = 'Codex 登录已失效，重新登录后可重试此消息'
export const claudeIncompleteReply = 'Claude Code 未确认最终答复'
const dependency = /\b(?:401|403)\b|no longer configured|unauthorized|authenticat|not logged in|invalid api key|credit balance|billing|quota|active writer|workspace routing|启动 harness/i

export function retryStatus(diagnostic: string) {
  const reason = effortUnavailable.test(diagnostic) ? '所选思考强度不可用'
    : modelUnavailable.test(diagnostic) ? '所选模型不可用'
    : quotaUnavailable.test(diagnostic) ? '模型额度暂不可用'
    : /authentication/i.test(diagnostic) ? '模型授权失败'
    : /workspace routing/i.test(diagnostic) ? '固定工作目录暂不可用'
    : /workspace permission/i.test(diagnostic) ? '运行权限暂不可用'
    : /active writer/i.test(diagnostic) ? '原线程暂不可用'
    : diagnostic === claudeIncompleteReply ? claudeIncompleteReply
    : /启动 harness/i.test(diagnostic) ? '运行器启动失败'
    : ''
  return reason ? `等待续接：${reason}` : '等待续接'
}

export function afterFailure(attempt: NativeAttempt, diagnostic: string, now: number, delay: number, limit: number): NativeAttempt {
  if (/^workspace (?:routing|permission):/i.test(diagnostic)) return { ...attempt, modelBlocked: undefined, dueAt: now + Math.max(delay, 300_000) }
  const modelBlocked = modelUnavailable.test(diagnostic) || effortUnavailable.test(diagnostic) ? 'model' : quotaUnavailable.test(diagnostic) ? 'quota' : undefined
  const wait = !!modelBlocked || (dependency.test(diagnostic) && !contextLost.test(diagnostic))
  const retries = attempt.retries + Number(!wait && !!attempt.nativeId)
  if (attempt.nativeId && !wait && (contextLost.test(diagnostic) || retries > limit)) {
    return { phase: 'handoff', accepted: false, retries: 0, generation: attempt.generation + 1,
      context: attempt.context, dueAt: now + (limit === 0 && attempt.generation === 0 ? 0 : delay),
      ...(attempt.hostedCheckpoint ? { hostedCheckpoint: attempt.hostedCheckpoint } : {}),
      ...(attempt.channel === undefined ? {} : { channel: attempt.channel }),
      ...(attempt.toolApprovals === undefined ? {} : { toolApprovals: attempt.toolApprovals }) }
  }
  return { ...attempt, priorUsage: undefined, retries, modelBlocked, dueAt: now + (wait ? Math.max(delay, 300_000) : delay) }
}

export function attemptPrompt(attempt: NativeAttempt, original: string, guidance = '') {
  if (attempt.accepted && attempt.nativeId) {
    const resume = '继续完成原始请求。核对已有工具结果，补齐最终答复；不要只汇报进度，也不要重复已完成的操作。'
    // Claude can consume queued_command attachments without restoring them on --resume.
    return { prompt: attempt.restoreQueuedGuidance && guidance ? resume + '\n\n【已送达的后续引导】\n' + guidance : resume, attach: false }
  }
  if (attempt.phase === 'original') return { prompt: original, attach: true }
  if (attempt.hostedCheckpoint) return { prompt: [
    '接续已送达的旧任务。先核查已有结果，只补做有证据表明尚未完成的工作。证据不足时说明缺口，避免重做可能已产生副作用的操作。',
    attempt.context ? `【近期历史与进度】\n${attempt.context}` : '',
    `【已送达的原请求，仅供核对】\n${original}`,
  ].filter(Boolean).join('\n\n'), attach: false }
  return { prompt: [
    guidance ? '接替同一用户会话中未完成的任务。按原始请求和后续引导继续，后续引导可以补充或修正原始请求。'
      : attempt.phase === 'migration'
      ? '这是迁入会话的下一轮。以下历史是参考，最后的用户请求才是本轮目标。'
      : attempt.phase === 'supplier'
      ? '这是同一用户会话在新供应上的下一轮。以下历史是参考，最后的用户请求才是本轮目标。'
      : '接替同一用户会话中未完成的任务。以下历史是参考，最后的用户请求才是本轮目标。',
    '先核对已完成的工作及工具结果，不要重复执行已完成的操作；继续直至交付最终答复。',
    attempt.context ? `【近期历史与进度】\n${attempt.context}` : '',
    `【原始用户请求】\n${original}`,
    guidance ? `【已送达的后续引导】\n${guidance}` : '',
  ].filter(Boolean).join('\n\n'), attach: true }
}
