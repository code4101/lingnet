import type { QueueControl, RuntimeModels, RuntimeSupplier } from './domain.ts'
import { EffortSelect, effortLabel, runnerDefault } from './EffortSelect.tsx'
import { allEffortLevels, effortLevels } from './runtime-efforts.ts'

export function controlLabel(control: QueueControl, suppliers: readonly RuntimeSupplier[] = []) {
  if (control.kind === 'pause') return '暂停器'
  if (control.runtime) {
    const { supplier, cwd, permissionMode } = control.runtime
    return [control.runtime.captured ? '切换模型' : '切换运行设置', control.model === null ? '运行器默认' : control.model,
      control.effort === null ? '默认强度' : control.effort && `强度 ${effortLabel(control.effort)}`,
      supplier === null ? '默认供应' : suppliers.find(option => option.id === supplier)?.label ?? supplier,
      cwd === null ? '默认目录' : cwd,
      permissionMode === null ? '默认权限' : permissionMode].filter(Boolean).join(' · ')
  }
  const effort = control.effort === null ? '运行器默认' : control.effort ? effortLabel(control.effort) : undefined
  return control.model !== undefined
    ? `切换模型 · ${control.model ?? '运行器默认'}${effort ? ` · 强度 ${effort}` : ''}` : `切换强度 · ${effort}`
}

export function controlEfforts(catalog: RuntimeModels | undefined, model: string) {
  if (!model) return allEffortLevels(catalog)
  return effortLevels(catalog, model === runnerDefault ? catalog?.defaultModel : model)
}
export function runtimeControl(model: string, effort: string, catalog?: RuntimeModels): QueueControl | undefined {
  if (model && model !== runnerDefault && !catalog?.models.includes(model)) return undefined
  if (effort && effort !== runnerDefault && !controlEfforts(catalog, model).includes(effort)) return undefined
  const nextEffort = effort === runnerDefault ? null : effort || undefined
  if (model) return { kind: 'model', model: model === runnerDefault ? null : model,
    ...(nextEffort === undefined ? {} : { effort: nextEffort }) }
  if (nextEffort !== undefined) return { kind: 'model', effort: nextEffort }
}

export function QueueControlFields({ kind, model, effort, when, catalog, setModel, setEffort, setWhen }: {
  kind: QueueControl['kind']; model: string; effort: string; when: string; catalog?: RuntimeModels
  setModel(value: string): void; setEffort(value: string): void; setWhen(value: string): void
}) {
  if (kind === 'pause') return <label>预约继续时间（留空则手动继续）
    <input type="datetime-local" value={when} onChange={event => setWhen(event.target.value)} />
  </label>
  const choices = controlEfforts(catalog, model)
  return <>
    <label>切换到模型<select value={model} onChange={event => {
      const value = event.target.value
      setModel(value)
      if (effort && effort !== runnerDefault && !controlEfforts(catalog, value).includes(effort)) setEffort('')
    }}>
      <option value="">保持不变</option>
      <option value={runnerDefault}>运行器默认</option>
      {model && model !== runnerDefault && !catalog?.models.includes(model) && <option value={model} disabled>{model}（不可用）</option>}
      {catalog?.models.map(value => <option value={value} key={value}>{value}</option>)}
    </select></label>
    {(!!choices.length || !!effort) && <label>切换到强度
      <EffortSelect choices={choices} value={effort} base="保持不变" allowDefault label="切换到强度" change={setEffort} />
    </label>}
  </>
}
