import type { RuntimeModels } from './domain.ts'
import { effortLevels } from './runtime-efforts.ts'
import { ComposerSelect } from './ComposerSelect.tsx'

const labels: Readonly<Record<string, string>> = {
  off: '关闭', none: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极限',
}
export const effortLabel = (level: string) => Object.hasOwn(labels, level) ? labels[level] : level
export const runnerDefault = '@default'

export function EffortSelect({ catalog, model, choices, value, label, base, allowDefault, disabled, change }: {
  catalog?: RuntimeModels; model?: string | null; choices?: readonly string[]; value: string; label: string; base: string; allowDefault?: boolean
  disabled?: boolean; change(value: string): void
}) {
  const levels = choices ?? effortLevels(catalog, model)
  const rows = [
    { value: '', label: base },
    ...(allowDefault ? [{ value: runnerDefault, label: '运行器默认' }] : []),
    ...(value && value !== runnerDefault && !levels.includes(value)
      ? [{ value, label: effortLabel(value) + '（不可用）', disabled: true }] : []),
    ...levels.map(level => ({ value: level, label: effortLabel(level) })),
  ]
  return <ComposerSelect label={label} value={value} options={rows} disabled={disabled} change={change} />
}
