import { formatChineseCompactNumber } from './numberFormat'

/** 宿主通用基础数据接口 /api/exchange-rates，报价不属于模型配置。 */
export interface ExchangeRates {
  base: string; rates: Record<string, number>; rate_date: string; updated_at: number
  provider: string; source: string; stale: boolean; next_update_at: number
}
type Source = { exchangeRates(): Promise<ExchangeRates> }
const storageKey = 'lingnet:exchange-rates'
const storage = () => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage } catch { return undefined }
}
/** 上次成功报价留在本地：刷新页面或接口暂不可用时先按它显示，拿到新报价再覆盖。 */
function readStored(): ExchangeRates | undefined {
  try {
    const value = JSON.parse(storage()?.getItem(storageKey) || 'null')
    if (value?.base !== 'USD' || !Number.isFinite(value.rates?.CNY) || value.rates.CNY <= 0) return
    return value as ExchangeRates
  } catch { /* 本地缓存只是展示加速，读不到就等接口。 */ }
}
function saveStored(value: ExchangeRates) {
  try { storage()?.setItem(storageKey, JSON.stringify(value)) } catch { /* 存不下不影响本次展示。 */ }
}
let snapshot: ExchangeRates | undefined = readStored()
const listeners = new Set<() => void>()
let pending: Promise<void> | undefined
let checkedAt = 0
let retryAt = 0

export function subscribeCurrency(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 宿主只有一份基础数据；组件共用请求，一小时复查缓存，不直接查询外部汇率源。 */
export function ensureCurrency(source: Source): Promise<void> {
  if (pending) return pending
  if (Date.now() - checkedAt < (snapshot ? 3600_000 : 60_000) || Date.now() < retryAt) return Promise.resolve()
  checkedAt = Date.now()
  pending = source.exchangeRates().then(value => {
    applyExchangeRates(value)
    retryAt = 0
  }).catch(() => {
    // 保留上次有效报价；短暂退避后重试，不让一次失败把占位文案锁住一分钟。
    retryAt = Date.now() + 5_000
  }).finally(() => { pending = undefined })
  return pending
}

/** 接受服务端同日快照，拒绝错币种/无效汇率；也供宿主主动更新基础数据。 */
export function applyExchangeRates(value: ExchangeRates): void {
  if (value.base !== 'USD' || !Number.isFinite(value.rates.CNY) || value.rates.CNY <= 0) throw new Error('无效的人民币汇率')
  snapshot = value
  saveStored(value)
  for (const listener of listeners) listener()
}

export function currencyQuote() {
  const value = snapshot
  return value ? {rate: value.rates.CNY, asOf: value.rate_date, provider: value.provider, source: value.source, stale: value.stale} : undefined
}

/** 底层金额保持原币，展示时才换算；基础数据未就绪不猜填。 */
export function cnyAmount(usd: number): string {
  const quote = currencyQuote()
  if (!quote) return ''
  return `¥${formatChineseCompactNumber(usd * quote.rate)}`
}
