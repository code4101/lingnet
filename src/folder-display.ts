import { useEffect, useState } from 'react'
import { api } from './client.ts'
import type { Folder, Overview, Viewer } from './domain.ts'

const byOwner = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const noNames: Record<string, string> = Object.freeze({})

export function useFolderOwnerNames(mode: Overview['mode'], viewer: Viewer | undefined, folders: Folder[]) {
  const owners = [...new Set(folders.map(folder => folder.owner).filter(id => id && id !== viewer?.id))].sort()
  const key = viewer && owners.length && mode !== 'compatibility' ? JSON.stringify([mode, viewer.id, owners]) : undefined
  const [result, setResult] = useState<{ key: string; names: Record<string, string> }>()
  useEffect(() => {
    if (!key) return
    const control = new AbortController()
    void api.folderOwners(control.signal).then(names => {
      if (!control.signal.aborted) setResult({ key, names })
    }).catch(() => { /* Public folder IDs remain available if the host directory is temporarily offline. */ })
    return () => control.abort()
  }, [key])
  return result?.key === key ? result?.names ?? noNames : noNames
}

export function folderTitle(folder: Folder, names: Readonly<Record<string, string>>, viewer?: Viewer) {
  const label = folder.owner && folder.owner !== viewer?.id ? names[folder.owner] ?? folder.ownerName : undefined
  return label ? `${label}/${folder.name}` : folder.name
}

export function folderOwnerSections(folders: Folder[], names: Readonly<Record<string, string>>, viewer?: Viewer) {
  const sections = new Map<string, { owner: string; label: string; folders: Folder[] }>()
  for (const folder of folders) {
    const owner = folder.owner ?? ''
    let section = sections.get(owner)
    if (!section) {
      const label = !owner ? '未绑定用户' : owner === viewer?.id ? viewer.name : names[owner] ?? folder.ownerName ?? `用户 ${owner}`
      sections.set(owner, section = { owner, label, folders: [] })
    }
    section.folders.push(folder)
  }
  const rank = (owner: string) => !owner ? 2 : owner === viewer?.id ? 0 : 1
  return [...sections.values()].sort((a, b) => rank(a.owner) - rank(b.owner) || byOwner.compare(a.label, b.label) ||
    (a.owner < b.owner ? -1 : a.owner === b.owner ? 0 : 1))
}
