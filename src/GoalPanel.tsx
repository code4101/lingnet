import { useEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import { ToolPanel } from './tool-panel.tsx'
import type { SessionRef } from './domain.ts'
import type { GoalAction, GoalStatus, GoalView } from './goal.ts'
import { formatChineseCompactNumber } from 'virtual:lingnet-question-size'

const statuses: Record<GoalStatus, string> = {
  active: '已启用', paused: '已暂停', blocked: '受阻', usageLimited: '额度用完', budgetLimited: '预算用完', complete: '已完成',
}
const format = { format: formatChineseCompactNumber } // 与一代一致：万/亿单位，最多 4 位有效数字

export function GoalPanel({ session, open, writable, running, close }: {
  session: SessionRef; open: boolean; writable: boolean; running: boolean; close: () => void
}) {
  const [view, setView] = useState<GoalView>()
  const [readError, setReadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const mutating = useRef(false)
  const pendingRead = useRef<AbortController | null>(null)
  const { ai, id } = session
  useEffect(() => {
    if (!open || mutating.current) return
    const stop = new AbortController()
    pendingRead.current = stop
    void api.goal({ ai, id }, stop.signal).then(data => {
      if (!stop.signal.aborted) { setView(data); setReadError('') }
    }).catch(error => {
      if (!stop.signal.aborted) setReadError(error instanceof Error ? error.message : '目标读取失败')
    })
    return () => {
      stop.abort()
      if (pendingRead.current === stop) pendingRead.current = null
    }
  }, [ai, id, open, running, revision])

  async function change(action: GoalAction) {
    if (mutating.current) return
    mutating.current = true
    pendingRead.current?.abort()
    setSaving(true)
    setReadError('')
    setActionError('')
    try { setView(await api.controlGoal(session, action)) }
    catch (error) { setActionError(error instanceof Error ? error.message : '目标操作失败') }
    finally { mutating.current = false; setSaving(false) }
  }

  const error = actionError || readError
  const goal = view?.goal
  const held = view?.continuationHeld
  return <ToolPanel title="目标" bodyClassName="tools-content" close={close}>
      {error && <p role="alert">{error} <button type="button" disabled={saving}
        onClick={() => { setActionError(''); setRevision(n => n + 1) }}>重新读取</button></p>}
      {!error && goal === undefined && <p role="status">正在读取目标…</p>}
      {goal === null && <p>当前会话没有目标。</p>}
      {goal && <article className="tool-card">
        <strong>{held && goal.status === 'active' ? '恢复备份后续跑待确认' : statuses[goal.status]}</strong>
        <p style={{ whiteSpace: 'pre-wrap' }}>{goal.objective}</p>
        <p>{format.format(goal.tokensUsed)}{goal.tokenBudget === null ? '' : ` / ${format.format(goal.tokenBudget)}`} tokens</p>
        {writable && <div>
          {goal.status === 'active' && !held && <button type="button" disabled={saving} onClick={() => void change('pause')}>暂停目标</button>}
          {(goal.status !== 'active' || held) && goal.status !== 'complete' && <button type="button" disabled={saving || running}
            onClick={() => void change('resume')}>恢复目标</button>}
          <button type="button" disabled={saving} onClick={() => void change('clear')}>清除目标</button>
        </div>}
      </article>}
  </ToolPanel>
}
