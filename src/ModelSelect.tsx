import type { RuntimeModels } from './domain.ts'
import { ComposerSelect } from './ComposerSelect.tsx'

export function ModelSelect({ catalog, model, label, disabled, compact, change }: {
  catalog: RuntimeModels; model?: string | null; label: string; disabled?: boolean; compact?: boolean; change(value: string | null): void
}) {
  // 模型列表本身按顺序排列，第一项就是默认；未固定模型时直接显示这一项，不再重复一行「默认」。
  const fallback = catalog.defaultModel && catalog.models.includes(catalog.defaultModel)
    ? catalog.defaultModel : catalog.models[0]
  const rows = [
    ...(model && !catalog.models.includes(model) ? [{ value: model, label: model + '（不可用）', disabled: true }] : []),
    ...catalog.models.map(item => ({ value: item, label: item })),
  ]
  return <ComposerSelect label={label} title={compact ? model || fallback : undefined}
    value={model ?? fallback ?? ''} options={rows} disabled={disabled}
    change={value => change(value || null)} />
}
