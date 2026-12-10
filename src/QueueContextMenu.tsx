import { ArrowDownWideNarrow, ArrowUpDown, Eye, MessageSquare, Minus, Pause, Plus, Settings2, Trash2 } from 'lucide-react'
import { queueAutomaticPlanMinimum, queuePlanMinimum } from './domain.ts'
import { MessageActionMenu, MessageMenuSubmenu, type MessageMenuTarget } from './MessageActionMenu.tsx'

const planTip = ['另起一个 AI（和这个会话同一个 harness、同一个模型，只读，在会话栏「自动」组里看得到）分析排队的这些消息：',
  '· 重排顺序：被依赖的先做，改同一块代码的挨在一起；',
  '· 挑出能并行的：改动范围和其余任务、和当前正在做的事不重叠的，补全上下文后另开新会话同时做，移出这个队列。',
  '结果直接生效，每条为什么这么排，悬停那条消息能看到；不满意可以再拖动调整。'].join('\n')
const autoTip = ['开着时一直按上面的办法排：队列每变一次（发出一条、加了、删了、改了）就在后台重新排程，'
  + '一般趁当前这一轮还在跑时就排好；这一轮结束时还没排好，下一条就等它排完再发（引导的照发）。',
  '适合排了一串、边做边加的长队列；关掉就回到按队列顺序发。按会话记住，服务重启后照旧开着。'].join('\n')

export const queueInteractive = 'input, textarea, select, button, a, [contenteditable]'

export function selectedQueueText(element: Element) {
  const selection = window.getSelection()
  return !!selection && !selection.isCollapsed && (element.contains(selection.anchorNode) || element.contains(selection.focusNode))
}

export function QueueContextMenu({ target, item, close, comment, add, remove, planning, canSetModel, setWeight, onWatch }: {
  target: MessageMenuTarget; item?: { id: string; control: boolean; weight?: number; watched?: boolean }; close(): void; comment?: () => void
  add?(placement: { kind: 'pause' | 'model'; anchor: string; side: 'before' | 'after' }): void; remove?(): void; canSetModel: boolean
  planning?: { count: number; running: boolean; automatic: boolean; start(): void; toggle(): void }
  setWeight?(weight: number): void; onWatch?(): void
}) {
  const weight = item?.weight ?? 0
  return <MessageActionMenu target={target} close={close} label="队列操作">{invoke => <>
    {item && onWatch && <button type="button" role="menuitemcheckbox" aria-checked={!!item.watched}
      title={item.watched ? '已关注：右侧滚动条显示黄色标记' : '关注后，送达后仍在右侧滚动条用黄色标出'}
      onClick={() => invoke(onWatch)}><Eye size={15} />关注
        {item.watched && <span className="menu-check" aria-hidden="true">✓</span>}</button>}
    {comment && <button type="button" role="menuitem" onClick={() => invoke(comment)}><MessageSquare size={15} />评论</button>}
    {item && (add || remove) && <MessageMenuSubmenu label="队列控制" icon={<Settings2 size={15} />}>
      {!item.control && <button type="button" role="menuitem"
        onClick={() => invoke(() => add?.({ kind: 'pause', anchor: item.id, side: 'before' }))}><Pause size={15} />在此前暂停</button>}
      {add && <button type="button" role="menuitem"
        onClick={() => invoke(() => add?.({ kind: 'pause', anchor: item.id, side: 'after' }))}><Pause size={15} />在此后暂停</button>}
      {add && canSetModel && <button type="button" role="menuitem"
        onClick={() => invoke(() => add?.({ kind: 'model', anchor: item.id, side: 'after' }))}><Settings2 size={15} />在此后切换当前模型</button>}
      {item.control && remove && <button type="button" role="menuitem" onClick={() => invoke(remove)}><Trash2 size={15} />删除控制项</button>}
    </MessageMenuSubmenu>}
    {item && !item.control && setWeight && <MessageMenuSubmenu label="优先级" icon={<ArrowUpDown size={15} />}>
      <p className="queue-plan-hint" role="note">队列权重 {weight}：越大越先运行，同权重保持现有顺序。</p>
      <button type="button" role="menuitem" title="提高权重，更早投递" disabled={weight >= 999}
        onClick={() => invoke(() => setWeight(weight + 1))}><Plus size={15} />权重 +1</button>
      <button type="button" role="menuitem" title="降低权重，更晚投递" disabled={weight <= -999}
        onClick={() => invoke(() => setWeight(weight - 1))}><Minus size={15} />权重 -1</button>
      {weight !== 0 && <button type="button" role="menuitem"
        onClick={() => invoke(() => setWeight(0))}><Trash2 size={15} />权重归零</button>}
    </MessageMenuSubmenu>}
    {planning && <MessageMenuSubmenu label="AI 排程" icon={<ArrowDownWideNarrow size={15} />}>
      {planning.count < queuePlanMinimum && <p className="queue-plan-hint" role="note">
        AI 排程至少需要 {queuePlanMinimum} 条可编辑的排队消息，当前 {planning.count} 条。
      </p>}
      <button type="button" role="menuitem" disabled={planning.count < queuePlanMinimum || planning.running}
        title={planning.count < queuePlanMinimum ? `至少 ${queuePlanMinimum} 条可编辑排队消息才能排程` : planTip}
        onClick={() => invoke(planning.start)}><ArrowDownWideNarrow size={15} />立即排程</button>
      <button type="button" role="menuitemcheckbox" aria-checked={planning.automatic}
        disabled={!planning.automatic && planning.count < queueAutomaticPlanMinimum}
        title={autoTip}
        onClick={() => invoke(planning.toggle)}><Settings2 size={15} />自动调度
          {planning.automatic && <span className="menu-check" aria-hidden="true">✓</span>}</button>
    </MessageMenuSubmenu>}
  </>}</MessageActionMenu>
}
