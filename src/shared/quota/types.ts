export interface CodexQuotaWindow {
  label: string
  remaining_percent: number
  reset_at: string
}

export interface CodexQuotaGroup {
  id: string
  name: string
  windows: CodexQuotaWindow[]
}

export interface CodexQuotaPoint {
  at: string
  /** None marks a reset break; the chart must not connect across it. */
  remaining_percent: number | null
}

export interface CodexQuotaPeriod {
  /** First-use trigger that starts this cycle; equals reset_at minus one period. */
  start_at: string
  reset_at: string
}

export interface CodexQuotaWindowHistory {
  name: string
  window_start: string
  window_end: string
  reset_at: string
  /** Reset period in minutes; 0 when the window has no reset concept. */
  period_minutes: number
  /** Each reset cycle's own start/reset pair; the previous cycle's end is not the next start. */
  periods: CodexQuotaPeriod[]
  remaining_percent: number | null
  points: CodexQuotaPoint[]
}

export interface CodexQuotaResponse {
  groups: CodexQuotaGroup[]
  general_window: CodexQuotaWindowHistory | null
  observed_at: string
  error: string
}

export interface OpenCodeUsageWindow {
  /** Stable source id shared with window_histories; older snapshots may omit it. */
  id?: 'rolling' | 'weekly' | 'monthly' | string
  label: string
  remaining_percent: number
  reset_at: string
  status: string
}

export interface DeepSeekBalanceItem {
  currency: string
  total_balance: string
  granted_balance: string
  topped_up_balance: string
}

export interface BalancePoint {
  at: string
  value: number
}

export interface BalanceWindow {
  window_start: string
  window_end: string
  points: BalancePoint[]
}

export interface DeepSeekBalanceResponse {
  available: boolean
  is_available: boolean
  balances: DeepSeekBalanceItem[]
  total_window: BalanceWindow | null
  observed_at: string
  error: string
}

export interface OpenCodeUsageResponse {
  available: boolean
  windows: OpenCodeUsageWindow[]
  /** Histories keyed by the same stable window id as `windows`. */
  window_histories?: Record<string, CodexQuotaWindowHistory>
  /** Legacy monthly-only field retained for older servers. */
  monthly_window: CodexQuotaWindowHistory | null
  observed_at: string
  error: string
  last_success_at?: string
  last_error?: string
  last_error_at?: string
}

export interface HahaModelWeekPeriod {
  start_at: string
  reset_at: string
  /** Estimated weekly quota (USD) this week's remaining line starts from. */
  start_value: number
}

export interface HahaModelWeek {
  week_start: string
  week_end: string
  used: number
  /** Finished week: actual spend; running week: spend scaled by elapsed share. */
  quota: number
  complete: boolean
}

export interface HahaModelWeeklyWindow {
  window_start: string
  window_end: string
  /** Largest estimated weekly quota over every recorded week (USD). */
  max: number
  periods: HahaModelWeekPeriod[]
  weeks: HahaModelWeek[]
  /** None marks the break between weeks. */
  points: { at: string; value: number | null }[]
}

export interface HahaModelDay {
  date: string
  values: Record<string, number>
}

export interface HahaModelUsageResponse {
  configured: boolean
  available: boolean
  balance: number | null
  used_total: number
  request_count: number | null
  source?: 'account' | 'token'
  token_name?: string
  active_key?: string
  stale?: boolean
  weekly_window: HahaModelWeeklyWindow | null
  daily_usage?: HahaModelDay[]
  daily_errors?: { date: string; total: number; categories: Record<string, number>; keys: Record<string, number> }[]
  errors_observed_at?: string
  errors_error?: string
  codehub_errors?: { date: string; final_errors: number; retries: number; by_status: Record<string, number>; by_kind: Record<string, number>; error_total?: number | null; error_categories?: Record<string, number> }[]
  codehub_errors_error?: string
  codehub_errors_observed_at?: string
  observed_at: string
  error: string
}

export interface OpenAiApiCredits {
  configured: boolean
  available: boolean
  monthly_allowance: number
  window_start: string
  window_end: string
  balance: number | null
  grant_amount: number | null
  grant_start: string
  observed_at: string
  points: { at: string; value: number | null }[]
  error: string
}

export type QuotaData = Partial<CodexQuotaResponse & OpenCodeUsageResponse & DeepSeekBalanceResponse & HahaModelUsageResponse & OpenAiApiCredits> & { balance_text?: string; url?: string }
export interface ProviderQuotaSnapshot {
  resource: string
  provider: string
  label: string
  scope?: string
  data: QuotaData
  stale?: boolean
  error?: string
}
