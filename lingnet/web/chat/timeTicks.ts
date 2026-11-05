/** 滚动条上的时间刻度：按消息时间算出换天、整点落在轴上的位置。
 *  锚点是带时间的消息（提问、回复）在轴上的位置；相邻两条跨了天，就在后一条的上沿画天刻度，
 *  同一天里跨了整点画小时刻度。小时刻度按轴上空间挑步长（1、2、3、6、12 小时），
 *  平均间距不到 MIN_GAP 就再放宽，12 小时都挤就不画小时，只留天刻度。 */
export type Anchor = { y: number; ts: number }
export type Tick = { y: number; ts: number; day: boolean; label: string }

const STEPS = [1, 2, 3, 6, 12]
/** 小时刻度的平均间距至少这么多像素；离已有刻度太近的单条也略掉 */
const MIN_GAP = 18
const MIN_NEAR = 6

const dayKey = (d: Date) => d.getFullYear() * 400 + d.getMonth() * 32 + d.getDate()
const WEEK = '日一二三四五六'

export function dayLabel(ts: number, now = Date.now()) {
  const d = new Date(ts)
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()}年`
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 周${WEEK[d.getDay()]}`
}
const hourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:00`

/** anchors 按 y 排好；track 是轴的像素高度 */
export function timeTicks(anchors: Anchor[], track: number, now = Date.now()): Tick[] {
  const days: Tick[] = []
  /** 同一天里相邻锚点之间的整点跨越：记下后一条的位置和它所在的小时 */
  const crossings: { y: number; ts: number; from: number; to: number }[] = []
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!, b = anchors[i]!
    const da = new Date(a.ts), db = new Date(b.ts)
    if (b.ts <= a.ts) continue
    if (dayKey(da) !== dayKey(db)) days.push({ y: b.y, ts: b.ts, day: true, label: dayLabel(b.ts, now) })
    else if (da.getHours() !== db.getHours()) crossings.push({ y: b.y, ts: b.ts, from: da.getHours(), to: db.getHours() })
  }
  for (const step of STEPS) {
    const hours = crossings.filter(c => Math.floor(c.from / step) !== Math.floor(c.to / step))
    if (!hours.length) return days
    if (track / (hours.length + days.length + 1) < MIN_GAP) continue
    const shown: Tick[] = [...days]
    for (const c of hours) {
      if (shown.some(t => Math.abs(t.y - c.y) < MIN_NEAR)) continue
      shown.push({ y: c.y, ts: c.ts, day: false, label: hourLabel(Math.floor(c.to / step) * step) })
    }
    return shown.sort((x, y) => x.y - y.y)
  }
  return days
}
