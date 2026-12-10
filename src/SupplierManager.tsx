import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from './client.ts'
import { harnessLabel, type Harness } from './domain.ts'
import { providersFor, supplierProviderLabel, type LocalSupplier, type LocalSupplierView, type SupplierDocument,
  type SupplierProvider } from './supplier-settings.ts'

interface Draft {
  id: string
  label: string
  harness: Harness
  provider: SupplierProvider
  baseUrl: string
  apiKey: string
  models: string
  defaultModel: string
  efforts: string
  wireModels: string
  env: Record<string, string>
  hasCredential: boolean
}

function splitList(value: string) {
  return [...new Set(value.split(/[\s,]+/).map(item => item.trim()).filter(Boolean))]
}

function draftOf(harness: Harness): Draft {
  return { id: '', label: '', harness, provider: providersFor(harness)[0]!, baseUrl: '', apiKey: '', models: '',
    defaultModel: '', efforts: '', wireModels: '', env: {}, hasCredential: false }
}

function editDraft(supplier: LocalSupplierView): Draft {
  return { id: supplier.id, label: supplier.label, harness: supplier.harness, provider: supplier.provider,
    baseUrl: supplier.baseUrl ?? '', apiKey: '', models: supplier.models.join(', '), defaultModel: supplier.defaultModel,
    efforts: supplier.efforts?.join(', ') ?? '',
    wireModels: Object.entries(supplier.wireModels ?? {}).map(([model, wire]) => `${model}=${wire}`).join('\n'),
    env: supplier.env ?? {}, hasCredential: supplier.hasCredential }
}

function parseWireModels(value: string) {
  const result: Record<string, string> = {}
  for (const line of value.split('\n')) {
    const [model, wire] = line.split('=').map(part => part.trim())
    if (model && wire && model !== wire) result[model] = wire
  }
  return result
}

/** 供应只属于当前设备；导出文件是迁移和备份的唯一通道。 */
export function SupplierManager({ close }: { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [rows, setRows] = useState<LocalSupplierView[]>([])
  const [draft, setDraft] = useState<Draft>(() => draftOf('codex'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [replace, setReplace] = useState(false)
  const [loadError, setLoadError] = useState('')

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => { void load() }, [])

  async function load() {
    try {
      const settings = await api.suppliers()
      setRows(settings.suppliers)
      setLoadError(settings.error ?? '')
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const models = useMemo(() => splitList(draft.models), [draft.models])
  const providers = providersFor(draft.harness)
  const editing = rows.find(row => row.id === draft.id)

  function reset(harness = draft.harness) {
    setDraft(draftOf(harness))
    setError('')
    setStatus('')
  }

  function chooseHarness(harness: Harness) {
    setDraft(previous => ({ ...previous, harness, provider: providersFor(harness)[0]! }))
    setError('')
  }

  async function save() {
    if (busy) return
    const label = draft.label.trim()
    const list = splitList(draft.models)
    if (!label) return setError('请填写供应名称')
    if (!list.length) return setError('请填写至少一个模型')
    const defaultModel = list.includes(draft.defaultModel) ? draft.defaultModel : list[0]!
    const efforts = splitList(draft.efforts)
    if (draft.provider !== 'account' && (!draft.baseUrl.trim() || (!draft.apiKey && !draft.hasCredential))) {
      return setError('请填写供应地址和密钥')
    }
    const supplier: LocalSupplier = { id: draft.id, label, harness: draft.harness, provider: draft.provider, models: list,
      defaultModel, ...(efforts.length ? { efforts } : {}), ...(draft.env && Object.keys(draft.env).length ? { env: draft.env } : {}) }
    if (draft.provider !== 'account') supplier.baseUrl = draft.baseUrl.trim()
    const wireModels = parseWireModels(draft.wireModels)
    if (Object.keys(wireModels).length) supplier.wireModels = wireModels
    if (draft.provider !== 'account' && draft.apiKey) supplier.apiKey = draft.apiKey
    setBusy(true)
    setError('')
    setStatus('')
    try {
      await api.saveSupplier(supplier)
      await load()
      reset(draft.harness)
      setStatus('已保存到本机')
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }

  async function remove(row: LocalSupplierView) {
    if (busy || !window.confirm(`删除本机供应「${row.label}」？`)) return
    setBusy(true)
    setError('')
    setStatus('')
    try {
      await api.removeSupplier(row.id)
      await load()
      if (draft.id === row.id) reset()
      setStatus('已删除')
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }

  async function importFile(file: File) {
    setBusy(true)
    setError('')
    setStatus('')
    try {
      let document: SupplierDocument
      try { document = JSON.parse(await file.text()) } catch { throw new Error('供应文件不是有效的 JSON') }
      const settings = await api.importSuppliers(document, replace)
      setRows(settings.suppliers)
      setLoadError(settings.error ?? '')
      setReplace(false)
      setStatus(`已导入 ${document.suppliers?.length ?? 0} 个供应`)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally {
      setBusy(false)
      if (picker.current) picker.current.value = ''
    }
  }

  async function exportFile() {
    setBusy(true)
    setError('')
    setStatus('')
    try {
      const url = URL.createObjectURL(await api.exportSuppliers())
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = 'lingnet-suppliers.json'
      anchor.click()
      URL.revokeObjectURL(url)
      setStatus('已导出，本机密钥已包含在文件中')
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }

  return <dialog ref={dialog} className="folder-editor supplier-manager" aria-labelledby="supplier-manager-title"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <h2 id="supplier-manager-title">供应管理</h2>
      <p className="muted">供应只保存在这台设备的灵网工作区，不会从 CodeYun 或其他设备同步。导出文件包含密钥，请只交给可信设备。</p>
      {loadError && <p role="alert">{loadError}</p>}
      <div className="supplier-toolbar">
        <button type="button" disabled={busy} onClick={() => picker.current?.click()}>导入供应</button>
        <button type="button" disabled={busy || !rows.length} onClick={() => void exportFile()}>导出供应</button>
        <label className="supplier-replace"><input type="checkbox" checked={replace} disabled={busy}
          onChange={event => setReplace(event.target.checked)} />导入时替换全部</label>
        <input ref={picker} type="file" accept="application/json,.json" hidden aria-label="选择供应文件"
          onChange={event => { const file = event.target.files?.[0]; if (file) void importFile(file) }} />
      </div>
      {rows.length > 0 && <div className="supplier-rows" role="list" aria-label="本机供应">
        {rows.map(row => <div role="listitem" className={'supplier-row' + (row.id === draft.id ? ' editing' : '')} key={row.id}>
          <div className="supplier-row-main">
            <strong>{row.label}</strong>
            <span className="muted">{harnessLabel[row.harness]} · {supplierProviderLabel[row.provider]} · {row.defaultModel}</span>
          </div>
          <button type="button" disabled={busy} onClick={() => { setDraft(editDraft(row)); setError(''); setStatus('') }}>编辑</button>
          <button type="button" disabled={busy} onClick={() => void remove(row)}>删除</button>
        </div>)}
      </div>}
      <fieldset disabled={busy}>
        <legend>{editing ? `编辑 ${editing.label}` : '新增供应'}</legend>
        {editing && <p className="muted">编号 {editing.id}</p>}
        <label>名称<input value={draft.label} maxLength={80} onChange={event => setDraft({ ...draft, label: event.target.value })} /></label>
        <label>运行器<select value={draft.harness} disabled={!!editing}
          onChange={event => chooseHarness(event.target.value as Harness)}>
          {(['codex', 'claude-code', 'dsh'] as Harness[]).map(harness =>
            <option key={harness} value={harness}>{harnessLabel[harness]}</option>)}
        </select></label>
        <label>供应方式<select value={draft.provider} onChange={event => setDraft({ ...draft, provider: event.target.value as SupplierProvider })}>
          {providers.map(provider => <option key={provider} value={provider}>{supplierProviderLabel[provider]}</option>)}
        </select></label>
        {draft.provider !== 'account' && <>
          <label>地址<input value={draft.baseUrl} placeholder="https://…/v1" inputMode="url"
            onChange={event => setDraft({ ...draft, baseUrl: event.target.value })} /></label>
          <label>密钥<input type="password" value={draft.apiKey} autoComplete="off"
            placeholder={draft.hasCredential ? '已保存，留空保持不变' : '只保存在本机'}
            onChange={event => setDraft({ ...draft, apiKey: event.target.value })} /></label>
        </>}
        <label>模型（逗号或换行分隔）<textarea rows={2} value={draft.models}
          onChange={event => {
            const next = event.target.value
            const list = splitList(next)
            setDraft({ ...draft, models: next, defaultModel: list.includes(draft.defaultModel) ? draft.defaultModel : list[0] ?? '' })
          }} /></label>
        <label>默认模型<select value={draft.defaultModel} onChange={event => setDraft({ ...draft, defaultModel: event.target.value })}>
          {models.length ? models.map(model => <option key={model}>{model}</option>) : <option value="">先填写模型</option>}
        </select></label>
        <label>思考强度（可选，逗号分隔）<input value={draft.efforts} placeholder="low, medium, high"
          onChange={event => setDraft({ ...draft, efforts: event.target.value })} /></label>
        <label>模型映射（可选，每行 显示名=上游名）<textarea rows={2} value={draft.wireModels}
          onChange={event => setDraft({ ...draft, wireModels: event.target.value })} /></label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      <div className="folder-editor-actions">
        <button type="button" disabled={busy} onClick={() => reset()}>清空</button>
        <button type="button" disabled={busy} onClick={close}>关闭</button>
        <button type="submit" disabled={busy}>保存到本机</button>
      </div>
    </form>
  </dialog>
}
