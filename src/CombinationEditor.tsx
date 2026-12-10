import { useEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import type { CombinationSettings } from './combination-settings.ts'
import { harnessLabel, type Harness } from './domain.ts'

export function CombinationEditor({ available, close }: { available: Harness[]; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [ai, setAi] = useState(available[0]!)
  const [view, setView] = useState<CombinationSettings>()
  const [editing, setEditing] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    const controller = new AbortController()
    setView(undefined)
    setError('')
    setSaved(false)
    void api.combinationSettings(ai, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setView(result)
      setEditing(result.policy.model || Object.keys(result.policy.routes)[0] || '')
    }).catch(error => {
      if (!controller.signal.aborted) setError(error.message)
    })
    return () => controller.abort()
  }, [ai, reload])

  async function save() {
    if (!view || busy) return
    setBusy(true)
    setError('')
    setSaved(false)
    setNotice('')
    try {
      setView(await api.saveCombinationSettings(ai, view.revision, view.policy))
      setSaved(true)
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  async function importFile(file: File) {
    setBusy(true)
    setError('')
    setSaved(false)
    setNotice('')
    try {
      let document: unknown
      try { document = JSON.parse(await file.text()) } catch { throw new Error('搭配文件不是有效的 JSON') }
      const result = await api.importCombinations(document)
      const imported = result.imported.map(item => harnessLabel[item])
      const skipped = result.skipped.map(row => `${harnessLabel[row.ai]}（${row.reason}）`)
      setNotice(imported.length
        ? `已导入 ${imported.join('、')}${skipped.length ? '；跳过 ' + skipped.join('、') : ''}`
        : `未导入：${skipped.join('、') || '文件中没有搭配'}`)
      setReload(value => value + 1)
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally {
      setBusy(false)
      if (picker.current) picker.current.value = ''
    }
  }

  async function exportFile() {
    setBusy(true)
    setError('')
    setSaved(false)
    setNotice('')
    try {
      const url = URL.createObjectURL(await api.exportCombinations())
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = 'lingnet-combinations.json'
      anchor.click()
      URL.revokeObjectURL(url)
      setNotice('已导出本机搭配')
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  const choices = view?.suppliers.filter(supplier => supplier.catalog.models.includes(editing)) ?? []
  const models = view ? [...new Set([...Object.keys(view.policy.routes),
    ...view.suppliers.flatMap(supplier => supplier.catalog.models)])] : []
  const route = view && Object.hasOwn(view.policy.routes, editing) ? view.policy.routes[editing]! : []
  function chooseSupplier(index: number, supplier: string) {
    if (!view || !editing) return
    const next = [...route]
    const prior = next.indexOf(supplier)
    if (!supplier) next.splice(index, 1)
    else if (index === next.length) next.push(supplier)
    else {
      if (prior !== -1) next[prior] = next[index]!
      next[index] = supplier
    }
    const routes = { ...view.policy.routes }
    if (next.length) routes[editing] = next
    else delete routes[editing]
    const model = view.policy.model === editing && !next.length ? '' : view.policy.model
    setView({ ...view, policy: { model, routes } })
    setSaved(false)
  }

  return <dialog ref={dialog} className="folder-editor combination-editor" aria-labelledby="combination-editor-title"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <h2 id="combination-editor-title">组合供应设置</h2>
      <div className="supplier-toolbar">
        <button type="button" disabled={busy} onClick={() => picker.current?.click()}>导入搭配</button>
        <button type="button" disabled={busy} onClick={() => void exportFile()}>导出搭配</button>
        <input ref={picker} type="file" accept="application/json,.json" hidden aria-label="选择搭配文件"
          onChange={event => { const file = event.target.files?.[0]; if (file) void importFile(file) }} />
      </div>
      <p className="muted">搭配只保存在这台设备的灵网工作区；导出文件不含供应密钥，可在另一台设备导入。</p>
      <label>运行器<select value={ai} disabled={busy} onChange={event => { setAi(event.target.value as Harness); setNotice('') }}>
        {available.map(item => <option key={item} value={item}>{harnessLabel[item]}</option>)}
      </select></label>
      {view && <>
        <label>组合默认模型<select value={view.policy.model} disabled={busy} onChange={event => {
          setView({ ...view, policy: { ...view.policy, model: event.target.value } })
          setSaved(false)
        }}>
          <option value="">未指定</option>
          {Object.keys(view.policy.routes).map(model => <option key={model}>{model}</option>)}
        </select></label>
        <label>编辑模型路由<select value={editing} disabled={busy} onChange={event => setEditing(event.target.value)}>
          <option value="">选择模型</option>
          {models.map(model => <option key={model}>{model}</option>)}
        </select></label>
        {editing && <fieldset disabled={busy}>
          <legend>按顺序使用供应</legend>
          {route.map((id, index) => <label key={index}>第 {index + 1} 顺位
            <select value={id} onChange={event => chooseSupplier(index, event.target.value)}>
              <option value="">移除此供应</option>
              {!choices.some(item => (item.id ?? 'default') === id) && <option value={id}>{id}（不可用）</option>}
              {choices.map(item => <option key={item.id ?? 'default'} value={item.id ?? 'default'}>{item.label}</option>)}
            </select>
          </label>)}
          <label>添加供应<select value="" onChange={event => chooseSupplier(route.length, event.target.value)}>
            <option value="">选择供应</option>
            {choices.filter(item => !route.includes(item.id ?? 'default')).map(item =>
              <option key={item.id ?? 'default'} value={item.id ?? 'default'}>{item.label}</option>)}
          </select></label>
        </fieldset>}
      </>}
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status">已保存</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="folder-editor-actions">
        {error && <button type="button" disabled={busy} onClick={() => setReload(value => value + 1)}>重新加载</button>}
        <button type="button" disabled={busy} onClick={close}>关闭</button>
        <button type="submit" disabled={!view || busy}>保存</button>
      </div>
    </form>
  </dialog>
}
