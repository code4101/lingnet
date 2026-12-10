import { api } from './client.ts'
import type { Conversation, QueueItem, QueuePlanView } from './domain.ts'

/** 排程器只认服务端判定，避免菜单按界面字段估算后又被 409 拒绝。 */
export const canPlanQueueItem = (item: QueueItem) => !!item.planEligible

/** 对齐一代 QueuePlan.vue：操作入口只在队列右键菜单，排程结果只占队列上方一行。 */
export function QueuePlanBanner({ plan, automatic, readonly, dismiss }: {
  plan?: QueuePlanView; automatic: boolean; readonly: boolean; dismiss(): void
}) {
  if (!plan) return null
  const label = automatic ? 'AI 调度' : 'AI 排程'
  if (plan.state === 'running') return <div className="queue-plan-banner" data-state="running">
    <span className="queue-plan-spin" aria-hidden="true" />
    <span className="queue-plan-text">{label}中：正在分析 {plan.count} 条排队的消息，{automatic ? '排好再发下一条' : '几分钟后自动重排'}</span>
  </div>
  const failed = plan.state === 'failed'
  return <div className={`queue-plan-banner${failed ? ' failed' : ''}`} data-state={plan.state}>
    <span className="queue-plan-label">{label}{failed && '失败'}</span>
    <span className="queue-plan-text" title={failed ? plan.error : plan.summary}>
      {failed ? `${plan.error}（队列没动）` : <>
        {plan.summary || '已重排'}
        {!!plan.parallel?.length && `；另开 ${plan.parallel.length} 个会话并行：${plan.parallel.map(group => group.task).join('；')}`}
      </>}
    </span>
    {!readonly && <button type="button" className="queue-plan-close" title="收起" aria-label="收起" onClick={dismiss}>✕</button>}
  </div>
}

export function QueuePlanPanel({ conversation, editable, action }: {
  conversation: Conversation; editable: boolean; action: (operation: () => Promise<unknown>) => Promise<boolean>
}) {
  const plan = conversation.queuePlan
  if (!plan) return null
  return <QueuePlanBanner plan={plan} automatic={!!conversation.queueAutoPlan} readonly={!editable}
    dismiss={() => void action(() => api.dismissQueuePlan(conversation.session, plan.id))} />
}
