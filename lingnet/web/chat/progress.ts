import { formatChineseCompactNumber } from '../numberFormat'
import type { DisplayItem } from './display'
import { toolSummary, toolVerb } from './toolSummary'

/** 运行中的进度说明：「工作中 9分21秒 · ↓ 1.42万 tokens · 思考了 1秒」这种一行字。 */

/** 秒数 → 「9分21秒」「1时2分」。 */
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  if (s < 60) return `${s}秒`
  if (s < 3600) return `${Math.floor(s / 60)}分${s % 60}秒`
  return `${Math.floor(s / 3600)}时${Math.floor((s % 3600) / 60)}分`
}

/** CC 自己写的时长（9m 21s、1h 2m、45s）→ 秒。 */
function parseDuration(text: string): number | null {
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/g)]
  if (!parts.length) return null
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1), 0)
}

/** 14.2k / 1.3m / 834 → 数值。 */
function parseCount(text: string): number {
  const match = /([\d.]+)\s*([km])?/i.exec(text)
  if (!match) return 0
  return Number(match[1]) * (match[2]?.toLowerCase() === 'k' ? 1e3 : match[2]?.toLowerCase() === 'm' ? 1e6 : 1)
}

/** 终端屏幕里 CC 的状态行（✻ Percolating… (9m 21s · ↓ 14.2k tokens · thought for 1s)）→ 中文进度；没有状态行返回空串。
 *  开头那个随机动词没有含义，不显示。 */
export function parseTerminalStatus(screen: string): string {
  const lines = screen.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^\s*\S\s+\S.*?…\s*\((.+)\)\s*$/.exec(lines[i] ?? '')
    if (!match) continue
    const parts = (match[1] ?? '').split('·').map(part => part.trim()).filter(Boolean).map(part => {
      if (/tokens?/i.test(part)) {
        const arrow = part.startsWith('↑') ? '↑ ' : part.startsWith('↓') ? '↓ ' : ''
        return `${arrow}${formatChineseCompactNumber(parseCount(part.replace(/^[↑↓]\s*/, '')))} tokens`
      }
      if (/^thinking$/i.test(part)) return '思考中'
      const thought = /^thought for (.+)$/i.exec(part)
      if (thought) { const s = parseDuration(thought[1] ?? ''); return s === null ? '' : `思考了 ${formatElapsed(s)}` }
      const seconds = /^[\d.]+\s*[hms](\s+[\d.]+\s*[ms])*$/.test(part) ? parseDuration(part) : null
      return seconds === null ? '' : formatElapsed(seconds)  // 其余（esc to interrupt 等按键提示）不显示
    })
    return parts.filter(Boolean).join(' · ')
  }
  return ''
}

/** 当前步骤：最后一条是还没出结果的工具调用就是「正在运行/读取/编辑 …」，正在流式输出的思考、回复是「思考中」「回复中」；
 *  判断不出来返回空串（由调用方显示「工作中」）。网页会话和终端会话共用。 */
export function currentStep(items: DisplayItem[]): string {
  const last = items[items.length - 1]
  if (last?.kind === 'thinking' && last.live) return '思考中'
  if (last?.kind === 'text' && last.live) return '回复中'
  if (last?.kind === 'tool' && !last.result) {
    const summary = toolSummary(last.name, last.input)
    return `正在${toolVerb(last.name)}${summary ? ` ${summary.length > 40 ? `${summary.slice(0, 40)}…` : summary}` : ''}`
  }
  return ''
}
