import type { DraftPermissionOption } from './domain.ts'
import { ComposerSelect } from './ComposerSelect.tsx'

const labels = new Map([
  ['read-only', '只读'], ['workspace-write', '可写工作区'], ['danger-full-access', '完全访问'],
  ['default', '逐项审批'], ['acceptEdits', '自动接受编辑'], ['plan', '计划模式'],
  ['auto', '自动模式'], ['bypassPermissions', '跳过审批'],
])
export const permissionModeLabel = (mode: string) => labels.get(mode) ?? mode

export function DraftPermissionSelect({ label, value, options, disabled, change }: {
  label: string; value?: string | null; options: readonly DraftPermissionOption[];
  disabled?: boolean; change(value: string | null): void
}) {
  return <select aria-label={label} value={value ?? ''} disabled={disabled}
    onChange={event => change(event.target.value || null)}>
    <option value="">运行器默认</option>
    {value && !options.some(option => option.mode === value) &&
      <option value={value} disabled>{permissionModeLabel(value)}（不可用）</option>}
    {options.map(option => <option value={option.mode} key={option.mode}>{permissionModeLabel(option.mode)}</option>)}
  </select>
}

/** 会话级运行权限：单层下拉，选项即最终档位，不区分“本条/新会话”。 */
export function SessionPermissionSelect({ value, options, disabled, change }: {
  value?: string | null; options: readonly string[]; disabled?: boolean; change(mode: string): void
}) {
  const rows = [
    ...(value && !options.includes(value) ? [{ value, label: permissionModeLabel(value) + '（不可用）', disabled: true }] : []),
    ...options.map(mode => ({ value: mode, label: permissionModeLabel(mode) })),
  ]
  return <ComposerSelect label="运行权限" title={value ? `运行权限：${permissionModeLabel(value)}` : '运行权限'}
    value={value ?? ''} options={rows} disabled={disabled} change={change} />
}
