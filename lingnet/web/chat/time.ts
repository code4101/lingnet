/** 用时，与 Codex 一致：30秒、4分钟 21秒、1小时 2分钟。 */
export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 ? `${minutes}分钟 ${seconds % 60}秒` : `${minutes}分钟`
  return minutes % 60 ? `${Math.floor(minutes / 60)}小时 ${minutes % 60}分钟` : `${Math.floor(minutes / 60)}小时`
}

/** 消息时间：今天只显示时分，往年带年份，其余带月日。 */
export function formatStamp(ms: number) {
  const date = new Date(ms), today = new Date()
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === today.toDateString()) return time
  const day = date.getFullYear() === today.getFullYear()
    ? date.toLocaleDateString([], { month: '2-digit', day: '2-digit' })
    : date.toLocaleDateString([], { year: 'numeric', month: '2-digit', day: '2-digit' })
  return `${day} ${time}`
}

/** 短时间（会话栏、排队消息共用）：今天 21:44；往前 6 天内 周三21:44（星期几不会重复）；更早 11/5；跨年 25/11/5。 */
export function shortStamp(ms: number, now = new Date()) {
  if (!ms) return ''
  const d = new Date(ms), pad = (n: number) => String(n).padStart(2, '0')
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return time
  if (d >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)) return `周${'日一二三四五六'[d.getDay()]}${time}`
  const day = `${d.getMonth() + 1}/${d.getDate()}`
  return d.getFullYear() === now.getFullYear() ? day : `${String(d.getFullYear()).slice(2)}/${day}`
}

/** 排队消息的时间标签：最后编辑（或加入队列）的时间，格式同会话栏；悬停看完整时间。时间戳是秒。 */
export function queuedAt(item: { created_at: number; updated_at?: number }) {
  return shortStamp((item.updated_at || item.created_at) * 1000)
}
export function queuedTip(item: { created_at: number; updated_at?: number }) {
  const at = new Date((item.updated_at || item.created_at) * 1000)
  return `排队中，${item.updated_at && item.updated_at - item.created_at > 1 ? '最后编辑于' : '加入于'} ${at.toLocaleString()}`
}
