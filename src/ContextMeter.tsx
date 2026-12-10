import { formatChineseCompactNumber as compactNumber } from 'virtual:lingnet-question-size'
import type { ContextUsage, Conversation } from './domain.ts'
import { MessageMetricDisclosure } from './MessageMetricDisclosure.tsx'

export function latestContextUsage(conversation: Conversation): ContextUsage | undefined {
  const { turn, messages } = conversation
  return turn ? turn.contextUsage : messages.findLast(message => message.role === 'assistant')?.usage?.context
}

export function ContextMeter({ usage: { used, size } }: { usage: ContextUsage }) {
  if (!Number.isFinite(used) || used <= 0) return null
  const capacity = size && Number.isFinite(size) && size > 0 ? size : undefined
  const percent = capacity === undefined ? undefined : Math.min(100, used / capacity * 100)
  const reading = capacity === undefined || percent === undefined ? `${compactNumber(used)}/未知`
    : `${compactNumber(used)}/${compactNumber(capacity)} （${Math.round(percent)}%）`
  const level = percent === undefined || percent < 80 ? undefined : percent < 95 ? 'tight' : 'full'
  return <MessageMetricDisclosure name={`上下文窗口 ${reading}`} label={
    <svg aria-hidden="true" className="context-meter" viewBox="0 0 24 24" data-level={level}>
      <circle cx="12" cy="12" r="8.5" className="context-track" />
      {percent !== undefined && <circle cx="12" cy="12" r="8.5" pathLength="100"
        className="context-used" strokeDasharray={`${percent} 100`} />}
    </svg>
  }>{() => <div className="context-meter-reading"><div>上下文窗口</div><div>{reading}</div></div>}</MessageMetricDisclosure>
}
