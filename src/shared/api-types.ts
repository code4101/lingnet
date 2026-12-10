/** 消息用量与计价的结构，仅本项目的展示组件使用。 */
export interface TokenUsage {
  input?: number
  output?: number
  cached_input?: number
  cache_write_input?: number
  cache_write_long_input?: number
  incomplete?: boolean
  scope?: 'main-loop'
}

export interface CostComponent {
  kind: string
  label: string
  tokens: number | null
  usd: number | null
}

export interface CostEstimate {
  usd: number
  model: string
  basis: 'api-standard'
  source: string
  as_of: string
  cache_known: boolean
  assumptions?: string[]
  breakdown?: CostComponent[]
  rates: {
    input: number
    cached_input: number
    cache_write_input: number
    cache_write_long_input?: number
    output: number
  }
}
