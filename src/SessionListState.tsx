import { counts, type Session, type SessionOutput } from './domain.ts'
import { shortSessionTime } from './session-display.ts'

const radius = 4.25

export function SessionListState({ session, spinTokens = 20, output }: { session: Session; spinTokens?: number; output?: SessionOutput }) {
  const { memoCount, queueCount, updatedAt, sidebarState } = session
  const waiting = sidebarState?.waiting || session.terminalState === 'waiting'
  const running = session.status === 'busy'
  const agents = Math.max(1, output?.agents ?? sidebarState?.agents ?? 1)
  const segment = (Math.PI * radius / agents).toFixed(2)
  const rate = output?.outputRate ?? sidebarState?.outputRate ?? 0
  const duration = rate > 0 ? Math.min(4, Math.max(.3, spinTokens / rate)) : 4
  return <span className="session-list-state" data-closed={!!sidebarState?.closed || session.archived}>
    {counts(memoCount, queueCount) && <span className="row-count" title={memoCount
      ? `${memoCount} 条备忘，${queueCount} 条排队任务` : `${queueCount} 条排队任务`}>
      {memoCount > 0 && <><b>{memoCount}</b>/</>}<em>{queueCount}</em>
    </span>}
    <span className="session-row-status">
      {waiting ? <span className="session-state-dot" data-state="waiting" role="img" aria-label="等待审批" title="等待审批" />
        : running ? <svg className="session-state-spin" viewBox="0 0 12 12" role="img" aria-label="运行中"
          style={{ animationDuration: `${duration.toFixed(2)}s` }}>
          <title>运行中</title><circle cx="6" cy="6" r={radius} strokeDasharray={`${segment} ${segment}`} />
        </svg> : sidebarState?.unread ? <span className="session-state-unread" title={`${sidebarState.unread} 条未读`}>{sidebarState.unread}</span>
          : <>
            {sidebarState?.failed ? <span className="session-state-dot" data-state="failed" role="img" aria-label="运行中断" title="运行中断" />
              : sidebarState?.unseen && <span className="session-state-dot" data-state="unseen" role="img" aria-label="有未读回复" title="有未读回复" />}
            <time title={updatedAt ? new Date(updatedAt).toLocaleString() : undefined}>{shortSessionTime(updatedAt)}</time>
          </>}
    </span>
  </span>
}
