import { useEffect, useRef, useState } from 'react'
import { folderDisplayLimits, harnesses, type Folder, type Harness, type Overview } from './domain.ts'

export type SessionCategory = 'current' | 'pinned' | 'automatic' | 'terminal' | 'archive'
/** marker：一代风格，正文里的 [Image #n] 是蓝色文本标识，未引用的图片也收成标识；inline：图片直接展开在提问里。 */
export type QuestionImageStyle = 'marker' | 'inline'
type FolderDisplayLimit = typeof folderDisplayLimits[number]
interface Preferences { hidden: string[]; openedShared: string[]; collapsed: string[]; category: SessionCategory;
  harness: Record<string, Harness>; limit: Record<string, FolderDisplayLimit>; imageStyle?: QuestionImageStyle; todayOnly?: boolean }
const empty: Preferences = { hidden: [], openedShared: [], collapsed: [], category: 'current', harness: {}, limit: {} }

function decode(raw: string | null): Preferences {
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  try {
    const data = JSON.parse(raw ?? '{}')
    const category = data?.category
    const harness: Preferences['harness'] = Object.fromEntries(Object.entries(data?.harness ?? {}).filter((entry): entry is [string, Harness] =>
      harnesses.includes(entry[1] as Harness)))
    const limit = Object.fromEntries(Object.entries(data?.limit ?? {}).filter((entry): entry is [string, FolderDisplayLimit] =>
      folderDisplayLimits.includes(entry[1] as FolderDisplayLimit)))
    return { hidden: strings(data?.hidden), openedShared: strings(data?.openedShared), collapsed: strings(data?.collapsed), harness, limit,
      category: category === 'pinned' || category === 'automatic' || category === 'terminal' || category === 'archive'
        ? category : 'current',
      // 旧「图片展示：内联展示」选项并入新设置，沿用用户原来的选择。
      imageStyle: data?.imageStyle === 'inline' || data?.imageStyle === 'marker' ? data.imageStyle
        : data?.inlineImages === true ? 'inline' : 'marker',
      todayOnly: data?.todayOnly === true,
      }
  } catch { return empty }
}

function read(key: string): Preferences {
  try { return decode(localStorage.getItem(key)) } catch { return empty }
}

export function useSidebarPreferences(mode: Overview['mode'], owner?: string) {
  const key = `lingnet:sidebar:${location.pathname}:${mode ?? 'unloaded'}${owner ? `:${encodeURIComponent(owner)}` : ''}`
  const [state, setState] = useState(() => ({ key, value: read(key) }))
  const latest = useRef(state)
  const current = state.key === key ? state.value : read(key)

  useEffect(() => {
    if (latest.current.key !== key) setState(latest.current = { key, value: read(key) })
    const sync = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return
      const value = decode(event.newValue)
      // Share directory preferences without navigating another open tab to a different category.
      const current = latest.current
      setState(latest.current = { key, value: { ...value, category: current.key === key ? current.value.category : value.category } })
    }
    addEventListener('storage', sync)
    return () => removeEventListener('storage', sync)
  }, [key])

  function save(update: (input: Preferences) => Preferences) {
    const value = update(latest.current.key === key ? latest.current.value : read(key))
    try { localStorage.setItem(key, JSON.stringify(value)) } catch {}
    setState(latest.current = { key, value })
  }

  function toggleCollapsed(id: string) {
    save(value => ({ ...value, collapsed: setMembership(value.collapsed, id, !value.collapsed.includes(id)) }))
  }

  const hidden = new Set(current.hidden)
  const openedShared = new Set(current.openedShared)
  return { collapsed: new Set(current.collapsed), toggleCollapsed,
    isFolderHidden: (folder: Folder) => hidden.has(folder.id) || (isShared(folder) && !openedShared.has(folder.id)),
    setFolderVisible(folder: Folder, visible: boolean) {
      save(value => ({ ...value,
        hidden: visible || !isShared(folder) ? setMembership(value.hidden, folder.id, !visible) : value.hidden,
        openedShared: isShared(folder) ? setMembership(value.openedShared, folder.id, visible) : value.openedShared,
      }))
    },
    folderLimit: (folder: string) => current.limit[folder] ?? 10,
    folderHarness: (folder: string) => current.harness[folder],
    imageStyle: current.imageStyle ?? 'marker' as const,
    setImageStyle: (imageStyle: QuestionImageStyle) => save(value => ({ ...value, imageStyle })),
    todayOnly: current.todayOnly === true,
    setTodayOnly: (todayOnly: boolean) => save(value => ({ ...value, todayOnly })),
    category: current.category, setCategory: (category: SessionCategory) => save(value => ({ ...value, category })) }
}

function isShared(folder: Folder) { return folder.permission === 'edit' || folder.permission === 'read' }

function setMembership(ids: string[], id: string, member: boolean) {
  const values = new Set(ids)
  if (member) values.add(id)
  else values.delete(id)
  return [...values]
}
