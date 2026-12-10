import { useMemo } from 'react'
import { harnessLabel, type Conversation, type HistoryCursor, type HistoryPage } from './domain.ts'
import { ToolPanel } from './tool-panel.tsx'
import { sessionContextEvidence } from './context-evidence.ts'

const statuses = { completed: '有成功记录', running: '等待结果', failed: '调用失败', denied: '未获许可', unknown: '结果未确认' }

export function SessionContext({ conversation, earlier, open, close }: {
  conversation: Conversation; earlier?: HistoryPage<HistoryCursor>; open: boolean; close(): void
}) {
  const { session, messages, nextBefore } = conversation
  const rows = useMemo(() => open ? sessionContextEvidence(earlier ? [...earlier.messages, ...messages] : messages) : [], [earlier, messages, open])
  const partial = (earlier ? earlier.nextBefore : nextBefore) != null
  return <ToolPanel title="会话上下文" bodyClassName="tools-content session-context" close={close}>
      <dl>
        <dt>运行器</dt><dd>{harnessLabel[session.ai]}</dd>
        <dt>会话</dt><dd>{session.id}</dd>
        <dt>工作目录</dt><dd>{session.cwd || '尚未指定'}</dd>
      </dl>
      {(['skill', 'instruction'] as const).map(kind => {
        const items = rows.filter(item => item.kind === kind)
        return <section key={kind}>
          <h3>{kind === 'skill' ? '技能调用与读取' : '指令文件读取'}</h3>
          {items.length ? <ul>{items.map(item => <li key={item.label}>
            <div>{item.label}</div><small>{item.tool} · {statuses[item.status]}</small>
          </li>)}</ul>
            : <p>当前记录中没有显式调用或读取证据</p>}
        </section>
      })}
      <p>{partial ? '仅包含已加载的消息片段。' : '依据当前已加载的会话记录。'}读取过不等于仍处于模型上下文中。</p>
  </ToolPanel>
}
