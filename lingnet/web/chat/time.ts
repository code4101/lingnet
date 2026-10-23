/** 用时：12s、3m 5s、1h 2m。 */
export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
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
