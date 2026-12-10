import { agentActive, type AgentActivity } from './agents.ts'
import { ToolPanel } from './tool-panel.tsx'

const agentStatus: Record<AgentActivity['status'], string> = {
  pending: '启动中', running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止', unknown: '状态未确认',
}

/** 子代理面板：列出当前会话的代理与状态，活动数量显示在标题里。 */
export function Agents({ rows = [], close }: { rows?: AgentActivity[]; close: () => void }) {
  const active = rows.filter(row => agentActive(row.status)).length
  return <ToolPanel title={<>子代理{active > 0 && <span className="agent-count">{active} 个活动中</span>}</>}
    label="子代理" bodyClassName="tools-content" close={close}>
      {!rows.length && <p className="aside-empty">已加载的记录中没有子代理</p>}
      {rows.map(row => <details key={row.id} className="agent-card">
        <summary><span>{row.label || row.task?.split('\n', 1)[0] || '子代理'}</span>
          <span className={`agent-state ${row.status}`}>{agentStatus[row.status]}</span></summary>
        <small className="agent-model">{row.model ? row.model + ' · ' : ''}{row.id}</small>
        {row.task && row.task !== row.label && <p>{row.task}</p>}
        {row.summary && <p>{row.summary}</p>}
      </details>)}
    </ToolPanel>
}
