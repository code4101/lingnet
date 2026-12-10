import { useEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import { folderDisplayLimits, folderRuntimeDefaults, harnessLabel, type Folder, type FolderSort, type Harness, type Overview, type RuntimeModels, type RuntimeSupplier, type WorkingDirectories } from './domain.ts'
import { FolderSharing } from './FolderSharing.tsx'
import { ModelSelect } from './ModelSelect.tsx'
import { EffortSelect } from './EffortSelect.tsx'
import { DirectoryPicker } from './DirectoryPicker.tsx'
import { SupplierSelect } from './SupplierSelect.tsx'
import { DraftPermissionSelect } from './DraftPermissionSelect.tsx'
import { effortLevels } from './runtime-efforts.ts'

const sortLabel: Record<FolderSort, string> = {
  'created-asc': '创建顺序（可拖动）', 'created-desc': '创建倒序（可拖动）',
  'updated-desc': '最近更新在前', 'updated-asc': '最早更新在前',
}

export function FolderEditor({ folder, activeHarness, available, runtimeModels, runtimeSuppliers, permissionOptions, directories, close, refresh, sharing, visibleSessions,
  confirmRemoval = false, initialSection, sessionCount, hide }: {
  sessionCount?: number
  folder?: Folder; available: Harness[]; runtimeModels: Partial<Record<Harness, RuntimeModels>>;
  runtimeSuppliers?: Partial<Record<Harness, RuntimeSupplier[]>>
  permissionOptions?: Overview['draftPermissionOptions']
  activeHarness?: Harness
  directories?: WorkingDirectories; close(): void; refresh(): Promise<unknown>; sharing?: boolean
  visibleSessions?: number
  confirmRemoval?: boolean
  initialSection?: 'sharing' | 'directory'
  hide?: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(folder?.name ?? '')
  const [harness, setHarness] = useState(activeHarness ?? folder?.harness ?? available[0])
  const defaults = folderRuntimeDefaults(folder, harness)
  const initialSupplier = harness ? folder?.draftSuppliers?.[harness] : undefined
  const [supplier, setSupplier] = useState<string | null>()
  const [permissionMode, setPermissionMode] = useState<string | null>()
  const permissionChoices = harness ? permissionOptions?.[harness] : undefined
  const savedPermission = harness ? folder?.draftPermissions?.[harness]?.mode : undefined
  const missingSupplier = supplier === undefined && !!initialSupplier && 'unavailable' in initialSupplier
  const supplierId = supplier === undefined && initialSupplier && 'supplier' in initialSupplier ? initialSupplier.supplier : supplier
  const suppliers = harness ? runtimeSuppliers?.[harness] ?? [] : []
  const catalogFor = (id?: string | null) => id ? suppliers.find(item => item.id === id && !item.unavailable)?.catalog : harness ? runtimeModels[harness] : undefined
  const [model, setModel] = useState<string | null>(defaults.model ?? null)
  const [effort, setEffort] = useState(defaults.effort ?? '')
  const [cwd, setCwd] = useState(folder?.cwd ?? '')
  const catalog = missingSupplier ? undefined : catalogFor(supplierId)
  const [sort, setSort] = useState<FolderSort>(folder?.sort ?? 'created-asc')
  const [limit, setLimit] = useState(visibleSessions ?? 10)
  const [confirming, confirm] = useState(confirmRemoval)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sharingOpen, showSharing] = useState(initialSection === 'sharing')
  useEffect(() => {
    dialog.current?.showModal()
    if (initialSection === 'directory') dialog.current?.querySelector<HTMLSelectElement>('.folder-directory-setting select')?.focus()
  }, [initialSection])

  async function perform(operation: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await operation() }
    catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); setBusy(false); return }
    void refresh().catch(() => {})
    close()
  }

  return <dialog ref={dialog} className="folder-editor folder-settings-dialog" aria-labelledby="folder-editor-title" onCancel={event => {
    event.preventDefault(); if (!busy) close()
  }}>
    {folder && sharingOpen ? <FolderSharing id={folder.id} back={() => showSharing(false)} saved={() => {
      void refresh().catch(() => {}); close()
    }} /> : <form className="folder-settings-form" onSubmit={event => {
      event.preventDefault()
      if (busy || confirming) return
      void perform(async () => {
        if (!folder && harness) await api.createFolder(name.trim(), harness, model ?? undefined, cwd || undefined, effort || undefined, supplier, permissionMode)
        const changedModel = model !== (defaults.model ?? null)
        const changedCwd = cwd !== (folder?.cwd ?? '')
        const changedEffort = effort !== (defaults.effort ?? '')
        if (folder) {
          const nextName = name.trim() === folder.name ? undefined : name.trim()
          const nextSort = sort === (folder.sort ?? 'created-asc') ? undefined : sort
          const displayLimit = visibleSessions !== undefined && limit !== visibleSessions ? limit : undefined
          const runtimeChanged = changedModel || changedEffort || supplier !== undefined || permissionMode !== undefined
          if (nextName !== undefined || nextSort || runtimeChanged || changedCwd || displayLimit !== undefined) {
            await api.updateFolder(folder.id, nextName, nextSort, changedModel ? model : undefined, changedCwd ? cwd || null : undefined,
              changedEffort ? effort || null : undefined, { displayLimit, runtime: runtimeChanged ? harness : undefined, supplier, permissionMode })
          }
        }
      })
    }}>
      <h2 id="folder-editor-title">{folder ? '分组设置' : '新建分组'}</h2>
      <div className="folder-settings-fields">
        <label className="folder-setting"><span className="folder-setting-key">分组名称</span>
          <input value={name} onChange={event => setName(event.target.value)} maxLength={80} required autoFocus /></label>
        {folder ? <label className="folder-setting"><span className="folder-setting-key">会话排序</span>
          <select value={sort} onChange={event => setSort(event.target.value as FolderSort)}>
            {Object.entries(sortLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label> : <label className="folder-setting"><span className="folder-setting-key">运行器</span>
          <select value={harness} onChange={event => {
            setHarness(event.target.value as Harness); setSupplier(undefined); setModel(null); setEffort(''); setPermissionMode(undefined)
          }}>
            {available.map(value => <option key={value} value={value}>{harnessLabel[value]}</option>)}
          </select></label>}
        {(suppliers.length > 0 || missingSupplier) && <label className="folder-setting"><span className="folder-setting-key">新会话默认供应</span>
          <SupplierSelect label="新会话默认供应" suppliers={suppliers} supplier={supplierId ?? undefined} unavailable={missingSupplier} disabled={busy}
            change={value => {
              const next = catalogFor(value)
              const compatible = model && next?.models.includes(model) ? model : null
              setSupplier(value)
              setModel(compatible)
              if (effort && !effortLevels(next, compatible).includes(effort)) setEffort('')
            }} />
        </label>}
        {!!permissionChoices && (!!permissionChoices.length || !!savedPermission) && <label className="folder-setting"><span className="folder-setting-key">新会话默认运行权限</span>
          <DraftPermissionSelect label="新会话默认运行权限" options={permissionChoices}
            value={permissionMode === undefined ? savedPermission : permissionMode} disabled={busy} change={setPermissionMode} />
        </label>}
        {visibleSessions !== undefined && <label className="folder-setting"><span className="folder-setting-key">显示数量</span>
          <select value={limit} onChange={event => setLimit(Number(event.target.value))}>
            {!folderDisplayLimits.some(value => value === visibleSessions) && <option value={visibleSessions}>{visibleSessions} 个</option>}
            {folderDisplayLimits.map(value => <option value={value} key={value}>{value ? `${value} 个` : '全部'}</option>)}
          </select></label>}
        {catalog && (catalog.models.length > 0 || model) && <label className="folder-setting"><span className="folder-setting-key">新会话默认模型</span>
          <ModelSelect catalog={catalog} model={model} label="新会话默认模型" change={value => {
            setModel(value)
            if (effort && !effortLevels(catalog, value).includes(effort)) setEffort('')
          }} disabled={busy} />
        </label>}
        {(!!effortLevels(catalog, model).length || !!effort) && <label className="folder-setting"><span className="folder-setting-key">新会话默认强度</span>
          <EffortSelect catalog={catalog} model={model} value={effort} base="运行器默认" label="新会话默认强度" change={setEffort} disabled={busy} />
        </label>}
        {directories && <div className="folder-setting folder-directory-setting"><span className="folder-setting-key">新会话工作目录</span>
          <DirectoryPicker config={directories} label="新会话工作目录" value={cwd} disabled={busy} change={setCwd} />
        </div>}
      </div>
      {error && <p role="alert">{error}</p>}
      {confirming && <p>{folder ? `删除“${folder.name}”并将组内 ${sessionCount ?? 0} 个会话移入归档？` : '删除分组？'}历史保留，可在归档中找到。</p>}
      <div className="folder-editor-actions folder-editor-footer">
        <button type="button" disabled={busy} onClick={confirming && !confirmRemoval ? () => confirm(false) : close}>取消</button>
        {folder && sharing && !confirming && <button type="button" disabled={busy} onClick={() => showSharing(true)}>分组权限</button>}
        {folder && hide && !confirming && <button type="button" disabled={busy} onClick={() => { hide(); close() }}>隐藏分组</button>}
        {folder && !confirming && <button type="button" disabled={busy} onClick={() => confirm(true)}>删除分组</button>}
        {folder && confirming ? <button type="button" disabled={busy} onClick={() => void perform(() => api.removeFolder(folder.id))}>删除并归档</button>
          : <button type="submit" disabled={busy || !name.trim()}>{folder ? '保存' : '创建'}</button>}
      </div>
    </form>}
  </dialog>
}
