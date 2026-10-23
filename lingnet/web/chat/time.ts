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
