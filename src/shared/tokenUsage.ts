import type { TokenUsage, CostEstimate } from './api-types'
import { formatChineseCompactNumber } from './numberFormat'
import { cnyAmount, currencyQuote } from './currency'

/** 0 是有效统计；未知的一侧留空，不把缺报伪装成零消耗。 */
export function tokenUsageLabel(tokens?: TokenUsage): string {
  const parts = ([['input', '输入'], ['output', '输出']] as const).flatMap(([key, label]) => {
    const value = tokens?.[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [`${label} ${formatChineseCompactNumber(value)}`] : []
  })
  return parts.length ? `${parts.join(' / ')} tokens` : ''
}


export function costLabel(cost?: CostEstimate | null): string {
  if (!cost || !Number.isFinite(cost.usd) || cost.usd < 0) return ''
  return cnyAmount(cost.usd)
}

/** Cache counters come from the provider, never from session/model continuity. */
export function cacheUsageLabel(tokens?: TokenUsage): string {
  if (!tokens) return ''
  const parts = ([['cached_input', '缓存命中'], ['cache_write_input', '缓存写入']] as const).flatMap(([key, label]) => {
    const value = tokens[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [`${label} ${formatChineseCompactNumber(value)}`] : []
  })
  if (!parts.length) return '缓存用量未报告'
  if (tokens.cached_input === undefined || tokens.cache_write_input === undefined) parts.push('缓存细分不完整')
  return parts.join(' / ')
}

export function usagePriceHint(tokens?: TokenUsage, cost?: CostEstimate | null): string {
  const detail = priceDetails(tokens, cost)
  return [detail.summary, '维度 / 用量（tokens） / 金额（¥）', ...detail.rows.map(row => `${row.label}  ${row.usage}  ${row.amount}`), ...detail.notes].filter(Boolean).join('\n')
}

/** Backend owns pricing; the tree only groups its disjoint fee components. */
export function priceDetails(tokens?: TokenUsage, cost?: CostEstimate | null) {
  type Node = {kind: string; label: string; tokens?: number | null; usd?: number | null; children?: Node[]}
  const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
  const count = (value: unknown) => valid(value) ? formatChineseCompactNumber(value) : '未报告'
  const sum = (values: (number | null | undefined)[]) => values.some(valid) ? values.reduce<number>((total, value) => total + (valid(value) ? value : 0), 0) : null
  const parts: Node[] = cost?.breakdown || ([
    ['cached_input', '缓存命中'], ['cache_write_input', '缓存写入'], ['output', '输出'],
  ] as const).map(([kind, label]) => ({kind, label, tokens: tokens?.[kind], usd: null}))
  const inputParts = parts.filter(part => ['input', 'cached_input', 'cache_write_input', 'cache_write_long_input'].includes(part.kind))
  const writes = inputParts.filter(part => part.kind.startsWith('cache_write') && part.tokens !== 0)
  const inputChildren: Node[] = inputParts.filter(part => !part.kind.startsWith('cache_write'))
    .map(part => ({...part, label: part.kind === 'cached_input' ? '缓存读取（命中）' : part.label}))
  if (writes.length > 1) {
    inputChildren.push({kind:'cache_write_total', label:'缓存写入', tokens:sum(writes.map(part=>part.tokens)), usd:sum(writes.map(part=>part.usd)),
      children:writes.map(part=>({...part, label:part.label.replace(/^缓存写入[（(](.*)[）)]$/, '$1')}))})
  } else inputChildren.push(...writes)
  const inputCount = tokens?.input ?? (inputParts.every(part=>valid(part.tokens)) ? sum(inputParts.map(part=>part.tokens)) : null)
  const roots: Node[] = [{kind:'input_total', label:'输入合计', tokens:inputCount, usd:sum(inputParts.map(part=>part.usd)), children:inputChildren},
    ...parts.filter(part=>!inputParts.includes(part) && part.kind !== 'tools')]
  if (!roots.some(part=>part.kind==='output')) roots.push({kind:'output',label:'输出',tokens:tokens?.output,usd:null})
  const tools = parts.find(part=>part.kind==='tools')
  if (tools && valid(tools.usd) && tools.usd > 0) roots.push(tools)
  if (cost) roots.push({kind:'estimated_total',
    label:tokens?.scope === 'main-loop' ? '主会话估算合计' : '已估算合计',
    usd:cost.usd})
  const flat: (Node & {depth:number; parent?:string; branch:string; aggregate:boolean})[] = []
  function flatten(nodes: Node[], depth = 0, parent?: string, prefix = '') {
    nodes.forEach((node,index)=>{
      const last = index === nodes.length - 1
      flat.push({...node,depth,parent,branch:depth ? prefix + (last ? '└─ ' : '├─ ') : '',aggregate:!!node.children?.length})
      if (node.children?.length) flatten(node.children,depth+1,node.kind,depth ? prefix + (last ? '   ' : '│  ') : '')
    })
  }
  flatten(roots)
  const rows = flat.map(part=>({...part, usage:part.kind==='estimated_total' ? '' : part.kind==='tools' ? '—' : count(part.tokens),
    amount:valid(part.usd) ? cnyAmount(part.usd) || '汇率待加载' : part.kind==='tools' ? '未计入' : '未计价'}))
  // Column alignment wins over trimming zeros, including subtotal/total rows.
  const numbers = rows.map(row=>row.amount.match(/^(¥\d+)(?:\.(\d+))?([万亿]?)$/))
  const decimals = Math.max(0,...numbers.map(match=>match?.[2]?.length || 0))
  rows.forEach((row,index)=>{
    const match=numbers[index]
    if (match) row.amount=`${match[1].slice(1)}${decimals ? `.${(match[2] || '').padEnd(decimals,'0')}` : ''}${match[3]}`
  })
  return {
    summary:'', // Input total now lives in the tree; don't repeat it above the table.
    hasAmountUnit:numbers.some(match=>!!match?.[3]),
    rows:rows.map(row=>{
      const match=row.amount.match(/^(\d+)(\.\d+)?([万亿]?)$/)
      return {...row,amountParts:match ? {integer:match[1],fraction:match[2] || '',unit:match[3]} : undefined}
    }),
    notes:[...(cost?.assumptions || []),
      ...(tokens?.incomplete ? ['本轮用量不完整，暂不估算费用。'] : []),
      ...(!cost && tokens && !tokens.incomplete && (!valid(tokens.input) || !valid(tokens.output)) ? ['缺少完整输入、输出统计，暂不估价。'] : []),
      ...(!cost ? ['暂无可核实的计价'] : [])],
  }
}

/** 这里只补充估算口径；不重复可见的金额。 */
export function costHint(cost: CostEstimate): string {
  const quote = currencyQuote()
  if (!quote) return ''
  const r = cost.rates
  return `${cost.model}  ${cost.as_of} Standard API 价，人民币/百万 tokens\n输入 ${cnyAmount(r.input)}  缓存读 ${cnyAmount(r.cached_input)}  缓存写 ${cnyAmount(r.cache_write_input)}  输出 ${cnyAmount(r.output)}\n参考汇率：1 USD = ${quote.rate} CNY（${quote.asOf}，${quote.provider}${quote.stale ? '，沿用上次报价' : ''}）\n${cost.cache_known ? '已计入缓存细分。' : '缺少缓存细分，输入按普通价估计。'}未计长上下文、速度档及工具附加费；订阅和渠道实际扣款另计。\n${cost.source}`
}
