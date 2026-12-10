import type { ToolActivity, TurnStep } from './domain.ts'
import { canonicalToolName } from './tool-label.ts'

export type TurnFileEffect = 'none' | 'read-only' | 'modified' | 'unknown'

const readOnlyTools = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'])
const writeTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'])
const neutralTools = new Set(['TodoWrite'])

/**
 * 从一轮提问的工具记录推断文件影响。这里只把“明确只读且证据完整”的轮次标为 read-only：
 * Bash、子代理、MCP、未知工具、未完成工具以及活动记录被截断的轮次都保持 unknown，
 * 避免把可能写入文件的命令误标成只读。没有工具记录的纯文本回复返回 none。
 */
export function turnFileEffect(activity?: readonly ToolActivity[], trace?: readonly TurnStep[]): TurnFileEffect {
  const traced = trace?.flatMap(step => step.kind === 'tools' ? step.ids ?? [] : []) ?? []
  if (!traced.length) return activity?.length ? 'unknown' : 'none'
  if (!activity?.length) return 'unknown'
  const rows = new Map(activity.map(row => [row.id, row]))
  const ids = new Set(traced)
  // 活动窗口会截断旧记录；trace 里的工具 id 必须都能找到对应活动，否则不能断言只读。
  if (traced.some(id => !rows.has(id)) || activity.some(row => !ids.has(row.id))) return 'unknown'
  let sawReadOnly = false
  for (const id of ids) {
    const row = rows.get(id)!
    if (row.status === 'running' || row.status === 'unknown') return 'unknown'
    const name = canonicalToolName(row.name)
    if (writeTools.has(name)) {
      // 写入失败或拒绝也不能当作只读轮次；用户需要知道这轮曾尝试修改文件。
      return row.status === 'completed' ? 'modified' : 'unknown'
    }
    if (readOnlyTools.has(name)) {
      if (row.status === 'completed') sawReadOnly = true
      else if (row.status !== 'failed' && row.status !== 'denied') return 'unknown'
      continue
    }
    if (neutralTools.has(name)) continue
    return 'unknown'
  }
  return sawReadOnly ? 'read-only' : 'none'
}
