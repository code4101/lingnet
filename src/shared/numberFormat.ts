/** 数值展示（与 CodeHub、CodeYun 一致）：万 / 亿单位，最多 4 位有效数字，如 35.17万、22.67亿。 */
export function formatChineseCompactNumber(value: unknown, significantDigits = 4): string {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric === 0) return '0'
  const sign = numeric < 0 ? '-' : ''
  const absolute = Math.abs(numeric)
  const [unit, divisor] = absolute >= 1e8 ? ['亿', 1e8] : absolute >= 1e4 ? ['万', 1e4] : ['', 1]
  const scaled = absolute / divisor
  const digits = Math.max(0, significantDigits - (Math.floor(Math.log10(scaled)) + 1))
  return `${sign}${scaled.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')}${unit}`
}
