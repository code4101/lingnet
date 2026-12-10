declare module 'virtual:lingnet-message-pricing' {
  type Tokens = { input?: number; output?: number; cached_input?: number; cache_write_input?: number
    cache_write_long_input?: number; incomplete?: boolean; scope?: 'main-loop' }
  type Cost = import('./domain.ts').MessageCost
  type Row = { kind: string; label: string; usage: string; amount: string; branch: string; depth: number; aggregate: boolean
    amountParts?: { integer: string; fraction: string; unit: string } }
  export const priceDetails: ((tokens?: Tokens, cost?: Cost) => { rows: Row[]; hasAmountUnit: boolean }) | null
  export function subscribeCurrency(listener: () => void): () => void
  export function currencyQuote(): { rate: number } | undefined
  export function cnyAmount(usd: number): string
  export function ensureCurrency(source: { exchangeRates(): Promise<{ base: string; rates: Record<string, number>
    rate_date: string; updated_at: number; provider: string; source: string; stale: boolean; next_update_at: number }> }): Promise<void>
}
