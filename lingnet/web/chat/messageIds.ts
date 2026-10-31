import type { ChatItem } from '../api'
import type { DisplayItem } from './display'

/** 去掉附件说明再比较：页面上显示「📎 文件名」，会话记录里是「附件（已保存在本机）：…」。 */
const bareText = (text: string) => text.split(/\n\n附件（已保存在本机）：|\n?📎 /)[0]!.trim()

/** 实时输出的条目没有消息 id：运行结束后拿最近一页历史，从末尾往前按“类型 + 正文”配对，把 mid 补上。
 *  只配对还没有 mid 的条目，正文对不上就停下（不会把反馈挂到别的消息上）。 */
export function adoptMessageIds(items: DisplayItem[], history: ChatItem[]) {
  const sources = history.filter(h => (h.kind === 'user' || h.kind === 'text') && h.mid) as Extract<ChatItem, { kind: 'user' | 'text' }>[]
  const known = new Set(items.map(i => 'mid' in i ? i.mid : undefined).filter(Boolean))
  let j = sources.length - 1
  for (let i = items.length - 1; i >= 0 && j >= 0; i--) {
    const item = items[i]!
    if (item.kind !== 'user' && item.kind !== 'text') continue
    if (item.mid) break
    const source = sources[j]!
    if (source.kind !== item.kind || known.has(source.mid)) break
    if (bareText(item.text) !== bareText(source.text)) break
    item.mid = source.mid
    j--
  }
}
