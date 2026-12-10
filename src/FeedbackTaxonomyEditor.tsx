import { useState } from 'react'
import { api } from './client.ts'
import type { FeedbackTaxonomy } from './domain.ts'

export function FeedbackTaxonomyEditor({ taxonomy, changed }: { taxonomy: FeedbackTaxonomy; changed(): void }) {
  const [key, setKey] = useState('')
  const [label, setLabel] = useState('')
  const [description, setDescription] = useState('')
  const [tag, setTag] = useState('')
  const [replace, setReplace] = useState('')
  const [working, setWorking] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const category = taxonomy.categories.find(item => item.key === key)
  function choose(value: string) {
    const selected = taxonomy.categories.find(item => item.key === value)
    setKey(value)
    setLabel(selected?.label ?? '')
    setDescription(selected?.description ?? '')
  }
  async function update(action: () => Promise<string>) {
    if (working) return
    setWorking(true)
    setError('')
    setStatus('')
    try { setStatus(await action()); changed() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setWorking(false) }
  }
  return <details className="feedback-taxonomy">
    <summary>管理类别和标签</summary>
    {taxonomy.categoriesWritable && <form onSubmit={event => {
      event.preventDefault()
      void update(async () => {
        const saved = await api.saveFeedbackCategory({ label, description }, key || undefined)
        setKey(saved.key); setLabel(saved.label); setDescription(saved.description)
        return '反馈类别已保存'
      })
    }}>
      <label>管理类别<select value={key} disabled={working} onChange={event => choose(event.target.value)}>
        <option value="">新建类别</option>
        {taxonomy.categories.map(item => <option key={item.key} value={item.key}>{item.label}{item.archived ? '（已停用）' : ''}</option>)}
      </select></label>
      <label>类别名称<input value={label} maxLength={80} disabled={working} onChange={event => setLabel(event.target.value)} /></label>
      <label>类别说明<textarea value={description} disabled={working} rows={2} onChange={event => setDescription(event.target.value)} /></label>
      <div className="folder-editor-actions">
        {category && <button type="button" disabled={working} onClick={() => void update(async () => {
          await api.saveFeedbackCategory({ archived: !category.archived }, category.key)
          return category.archived ? '反馈类别已启用' : '反馈类别已停用'
        })}>{category.archived ? '启用类别' : '停用类别'}</button>}
        <button type="submit" disabled={working || !label.trim()}>保存类别</button>
      </div>
    </form>}
    {taxonomy.tagsWritable && <form onSubmit={event => {
      event.preventDefault()
      void update(async () => {
        const result = await api.renameFeedbackTag(tag, replace)
        setTag(''); setReplace('')
        return `已更新 ${result.changed} 条评论`
      })
    }}>
      <label>原标签<select value={tag} disabled={working} onChange={event => setTag(event.target.value)}>
        <option value="">选择标签</option>
        {taxonomy.tags.filter(item => item.count > 0).map(item => <option key={item.tag} value={item.tag}>{item.tag}（{item.count}）</option>)}
      </select></label>
      <label>新标签<input maxLength={250} value={replace} disabled={working} onChange={event => setReplace(event.target.value)} /></label>
      <div className="folder-editor-actions">
        <button type="submit" disabled={working || !tag || !replace.trim()}>替换或合并标签</button>
      </div>
    </form>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </details>
}
