import type { ToolActivity, Turn } from './domain.ts'
import { runningToolLabel } from './tool-label.ts'

/** 对齐一代 currentStep：审批/提问优先，其次正在运行的具名工具，再其次是思考、回复，最后是工作中。 */
export function turnStatusLabel(turn: Pick<Turn, 'phase' | 'approvals' | 'questionRequests'> & { text?: string },
  activeRows?: readonly ToolActivity[] | null) {
  if (turn.questionRequests?.length) return '等待回答'
  if (turn.approvals?.length) return '等待工具审批'
  const running = activeRows?.slice().reverse().find(row => row.status === 'running')
  if (running) return runningToolLabel(running)
  if (turn.phase === 'thinking') return '思考中'
  if (turn.phase === 'replying') return '回复中'
  // 旧进程只有 thinking/working；换代窗口内仍按已出现的文字显示回复中。
  // 新进程会用 replying 阶段覆盖，工具完成后因有 activity 行而回到工作中。
  if (turn.phase === 'working' && turn.text && !activeRows?.length) return '回复中'
  return '工作中'
}
