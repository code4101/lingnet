export const goalContinuationPrefix = 'Continue working toward the active thread goal.'
export const goalStatuses = ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'] as const
export type GoalStatus = typeof goalStatuses[number]
export type GoalAction = 'pause' | 'resume' | 'clear'
export interface ThreadGoal {
  threadId: string
  objective: string
  status: GoalStatus
  tokenBudget: number | null
  tokensUsed: number
  timeUsedSeconds: number
  createdAt: number
  updatedAt: number
}

export interface GoalView {
  goal: ThreadGoal | null
  continuationHeld?: true
}
