import type { ToolActivity, TurnStep } from './domain.ts'

export interface TraceItem {
  key: string
  step: TurnStep
  text?: string
  tools?: ToolActivity[]
}

/** 官方 Claude Code 一段连续思考只显示一行；正文里只剩空白的间隔不算过程，
 *  去掉之后相邻的思考并成一条，避免滚出一列重复的「已思考」。 */
export function mergeThinking(items: TraceItem[]): TraceItem[] {
  const merged: TraceItem[] = []
  for (const item of items) {
    const previous = merged.at(-1)
    if (item.step.kind === 'thinking' && previous?.step.kind === 'thinking') {
      const before = previous.step.text ?? ''
      const after = item.step.text ?? ''
      previous.step = { ...previous.step, text: before + (before && after && !before.endsWith('\n') ? '\n\n' : '') + after }
      continue
    }
    merged.push({ ...item, step: { ...item.step } })
  }
  return merged
}
