import type { ChannelAvailability, RuntimeSupplier } from './domain.ts'

export function SupplierSelect({ suppliers, supplier, unavailable, label, disabled, change }: {
  suppliers: readonly RuntimeSupplier[]; supplier?: string; unavailable?: boolean; label: string; disabled?: boolean
  change(value: string | null): void
}) {
  const primary = suppliers.find(item => item.id === null)
  return <select className="composer-supplier" aria-label={label} value={unavailable ? '@unavailable' : supplier ?? ''} disabled={disabled}
    onChange={event => change(event.target.value || null)}>
    {unavailable && <option value="@unavailable" disabled>原供应不可用</option>}
    {primary && <option value="" disabled={!!primary.unavailable}>{primary.label}</option>}
    {supplier && !suppliers.some(item => item.id === supplier) && <option value={supplier} disabled>{supplier}（不可用）</option>}
    {suppliers.flatMap(item => item.id ? [<option key={item.id} value={item.id} disabled={item.unavailable}>
      {item.label}{item.unavailable ? '（不可用）' : ''}</option>] : [])}
  </select>
}

/** 对齐一代 ChannelPicker 的供应列表：一层列表，当前项带 ✓，点选即切换并关闭。 */
export function SupplierList({ suppliers, supplier, unavailable, label, disabled, change, close }: {
  suppliers: readonly RuntimeSupplier[]; supplier?: string; unavailable?: boolean; label: string; disabled?: boolean
  change(value: string | null): void; close(): void
}) {
  const current = unavailable ? '@unavailable' : supplier ?? ''
  const rows: { value: string; label: string; disabled?: boolean; availability?: ChannelAvailability }[] = [
    ...(unavailable ? [{ value: '@unavailable', label: '原供应不可用', disabled: true }] : []),
    ...(supplier && !suppliers.some(item => item.id === supplier) ? [{ value: supplier, label: `${supplier}（不可用）`, disabled: true }] : []),
    // One row per real channel, including the primary account (id null) under its original
    // first-generation label. Never add a second "runner default" row.
    ...suppliers.map(item => ({ value: item.id ?? '', label: item.label + (item.unavailable ? '（不可用）' : ''),
      disabled: item.unavailable, availability: item.availability })),
  ]
  return <div className="supplier-list" role="group" aria-label={label}>
    {rows.map(row => <button key={row.value} type="button" role="menuitemradio" aria-checked={row.value === current}
      className={row.value === current ? 'picked' : undefined} disabled={disabled || row.disabled}
      onClick={() => { if (row.value !== current) change(row.value || null); close() }}>
      <span className="check" aria-hidden="true">{row.value === current ? '✓' : ''}</span>{row.label}
      {row.availability && <span className="supplier-phase" data-peak={row.availability.phase === 'peak' || undefined}
        title={row.availability.phase_title}>{row.availability.phase_label}</span>}
    </button>)}
  </div>
}
