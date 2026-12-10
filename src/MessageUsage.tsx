import { useEffect, useSyncExternalStore } from 'react'
import { cnyAmount, currencyQuote, ensureCurrency, priceDetails, subscribeCurrency } from 'virtual:lingnet-message-pricing'
import type { MessageUsage } from './domain.ts'
import { MessageMetricDisclosure } from './MessageMetricDisclosure.tsx'
import { formatChineseCompactNumber } from 'virtual:lingnet-question-size'

const tokenFormat = { format: formatChineseCompactNumber } // 与一代一致：万/亿单位，最多 4 位有效数字
const currencyRate = () => currencyQuote()?.rate

function exchangeRates() {
  return fetch('/api/exchange-rates').then(response => {
    if (!response.ok) throw new Error('参考汇率暂不可用')
    return response.json()
  })
}

export function UsageDetails({ usage }: { usage: MessageUsage }) {
  useSyncExternalStore(subscribeCurrency, currencyRate)
  const savedEstimate = usage.costSource === 'legacy-estimate' && usage.usd !== undefined &&
    Number.isFinite(usage.usd) && usage.usd >= 0 ? { usd: usage.usd } : undefined
  const cost = usage.incomplete || usage.priceUnavailable ? undefined : usage.estimatedCost ??
    savedEstimate
  const label = cost ? cnyAmount(cost.usd) : ''
  const hasTurnUsage = !!cost || [usage.input, usage.output, usage.cachedInput, usage.cacheWriteInput].some(value => value !== undefined)
  useEffect(() => { if (cost) void ensureCurrency({ exchangeRates }) }, [cost?.usd])
  if (!hasTurnUsage) return null
  function renderDetails() {
    const details = hasTurnUsage ? priceDetails?.({ input: usage.input, output: usage.output, cached_input: usage.cachedInput,
      cache_write_input: usage.cacheWriteInput, cache_write_long_input: usage.cacheWriteLongInput,
      incomplete: usage.incomplete, scope: usage.scope }, cost) : undefined
    return <>
      {details ? <table aria-label="本轮费用明细" data-amount-unit={details.hasAmountUnit}>
        <thead><tr><th scope="col">维度</th><th scope="col">用量（tokens）</th><th scope="col">金额（¥）</th></tr></thead>
        <tbody>{details.rows.map(row => <tr key={row.kind} data-total={row.kind === 'estimated_total'} aria-level={row.depth + 1}>
          <th scope="row" data-aggregate={row.aggregate}>
            {row.branch && <span className="usage-branch" aria-hidden="true">{row.branch}</span>}{row.label}</th>
          <td>{row.usage}</td><td>{row.amountParts ? <span className="usage-amount">
            <span>{row.amountParts.integer}</span><span>{row.amountParts.fraction}</span><span>{row.amountParts.unit}</span>
          </span> : row.amount}</td>
        </tr>)}</tbody>
      </table> : hasTurnUsage && <dl>{([
        ['输入合计', usage.input], ['缓存命中', usage.cachedInput], ['缓存写入', usage.cacheWriteInput], ['输出', usage.output],
      ] as const).map(([name, count]) => count !== undefined && <div key={name}><dt>{name}</dt><dd>{tokenFormat.format(count)}</dd></div>)}</dl>}
    </>
  }
  return <MessageMetricDisclosure name="查看本轮费用明细"
    label={label || '—'}>{renderDetails}</MessageMetricDisclosure>
}
