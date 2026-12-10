import { useMemo, useRef, useState, type DragEvent } from 'react'
import { keyOf, type Folder, type Session, type SessionPlacement } from './domain.ts'

const dragType = 'application/x-lingnet-catalog'
type DragSource = { kind: 'session'; session: Session } | { kind: 'folder'; folder: string }
type Drop = { folder: string; session?: Session; edge: 'before' | 'inside' | 'after'; zone?: 'group' }
const identity = (value: DragSource) => value.kind === 'folder' ? `folder:${value.folder}` : `session:${keyOf(value.session)}`

export function useCatalogDrag(folders: Folder[], sessions: Session[], commands: {
  place(session: Session, placement: SessionPlacement): void
  order(ids: string[]): void
}) {
  const source = useRef<DragSource | null>(null)
  // 被拖动项本身降透明度，剩余的高亮才能被看成“落点”，而不是又一团模糊效果。
  const [active, setActive] = useState<string>()
  const [over, setOver] = useState<Drop>()
  const byKey = useMemo(() => new Map(sessions.map(item => [keyOf(item), item])), [sessions])
  const clear = () => { source.current = null; setActive(undefined); setOver(undefined) }
  const begin = (event: DragEvent, value: DragSource) => {
    source.current = value
    setActive(identity(value))
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.clearData()
    event.dataTransfer.setData(dragType, '')
  }
  const show = (next: Drop) => setOver(previous => previous?.folder === next.folder && previous?.session === next.session &&
    previous?.edge === next.edge && previous?.zone === next.zone ? previous : next)
  const target = (event: DragEvent, folder: Folder, session?: Session): Drop | undefined => {
    const dragged = source.current
    if (!dragged || !folder.writable || !event.dataTransfer.types.includes(dragType)) return
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = (event.clientY - rect.top) / Math.max(rect.height, 1)
    if (dragged.kind === 'folder') {
      if (session || dragged.folder === folder.id) return
      return { folder: folder.id, edge: ratio < 0.5 ? 'before' : 'after' }
    }
    const sourceKey = keyOf(dragged.session)
    const edge = !session || folder.sort?.startsWith('updated') ? 'inside' : ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'inside'
    const seen = new Set([sourceKey])
    let ancestor = session
    while (ancestor) {
      const key = keyOf(ancestor)
      if (seen.has(key)) return
      seen.add(key)
      ancestor = ancestor.parent ? byKey.get(keyOf(ancestor.parent)) : undefined
    }
    return { folder: folder.id, session, edge }
  }
  const events = (folder: Folder, session?: Session) => ({
    onDragOver(event: DragEvent) {
      const next = target(event, folder, session)
      if (!next) { setOver(undefined); return }
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      show(next)
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(undefined)
    },
    onDrop(event: DragEvent) {
      const dragged = source.current
      const next = target(event, folder, session)
      clear()
      if (!dragged || !next) return
      event.preventDefault()
      event.stopPropagation()
      if (dragged.kind === 'folder') {
        const ids = folders.filter(item => item.writable && item.id !== dragged.folder).map(item => item.id)
        ids.splice(ids.indexOf(folder.id) + Number(next.edge === 'after'), 0, dragged.folder)
        commands.order(ids)
      } else {
        commands.place(dragged.session, { sourceFolder: dragged.session.folder, folder: folder.id,
          parent: next.edge === 'inside' ? session ?? null : session?.parent ?? null,
          relative: next.edge === 'inside' ? null : session ?? null, after: next.edge === 'after' })
      }
    },
  })
  // 分组列表的空白处也能落下：会话追加到分组末尾，不必瞄准最后一行的下沿。
  const append = (event: DragEvent, folder: Folder): Drop | undefined => {
    const dragged = source.current
    if (!dragged || dragged.kind !== 'session' || !folder.writable || !event.dataTransfer.types.includes(dragType)) return
    return { folder: folder.id, edge: 'inside', zone: 'group' }
  }
  const groupEvents = (folder: Folder) => ({
    onDragOver(event: DragEvent) {
      const next = append(event, folder)
      if (!next) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      show(next)
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(undefined)
    },
    onDrop(event: DragEvent) {
      const dragged = source.current
      const next = append(event, folder)
      clear()
      if (!dragged || dragged.kind !== 'session' || !next) return
      event.preventDefault()
      commands.place(dragged.session, { sourceFolder: dragged.session.folder, folder: folder.id,
        parent: null, relative: null, after: false })
    },
  })
  return {
    begin, clear, events, groupEvents,
    // 拖动中的来源项：视觉上压暗，避免和落点高亮混在一起。
    dragging: (folder: Folder, session?: Session) =>
      active === (session ? `session:${keyOf(session)}` : `folder:${folder.id}`),
    edge: (folder: Folder, session?: Session) =>
      over?.folder === folder.id && over.zone === undefined && over.session === session ? over.edge : undefined,
    zone: (folder: Folder) => over?.folder === folder.id && over.zone === 'group' ? 'inside' as const : undefined,
  }
}

type PinDrop = { session: Session | null; after: boolean; end?: true }

/** 置顶视图跨分组收集会话，因此单独拖拽，只调整置顶顺序，不移动分组。 */
export function usePinnedDrag(commands: { move(session: Session, relative: Session | null, after: boolean): void }) {
  const source = useRef<Session | null>(null)
  const [active, setActive] = useState<string>()
  const [over, setOver] = useState<PinDrop>()
  const clear = () => { source.current = null; setActive(undefined); setOver(undefined) }
  const begin = (event: DragEvent, session: Session) => {
    source.current = session
    setActive(keyOf(session))
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.clearData()
    event.dataTransfer.setData(dragType, '')
  }
  const target = (event: DragEvent, session: Session) => {
    const dragged = source.current
    if (!dragged || keyOf(dragged) === keyOf(session) || !event.dataTransfer.types.includes(dragType)) return
    const rect = event.currentTarget.getBoundingClientRect()
    const after = (event.clientY - rect.top) / Math.max(rect.height, 1) >= 0.5
    return { session, after }
  }
  const events = (session: Session) => ({
    onDragOver(event: DragEvent) {
      const next = target(event, session)
      if (!next) { setOver(undefined); return }
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      setOver(next)
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(undefined)
    },
    onDrop(event: DragEvent) {
      const dragged = source.current
      const next = target(event, session)
      clear()
      if (!dragged || !next) return
      event.preventDefault()
      event.stopPropagation()
      commands.move(dragged, next.session, next.after)
    },
  })
  const groupEvents = () => ({
    onDragOver(event: DragEvent) {
      if (!source.current || !event.dataTransfer.types.includes(dragType)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      setOver({ session: null, after: true, end: true })
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(undefined)
    },
    onDrop(event: DragEvent) {
      const dragged = source.current
      clear()
      if (!dragged) return
      event.preventDefault()
      commands.move(dragged, null, false)
    },
  })
  return {
    begin, clear, events, groupEvents,
    dragging: (session: Session) => active === keyOf(session),
    edge: (session: Session) => over?.session === session ? over.after ? 'after' as const : 'before' as const : undefined,
    zone: () => over?.end ? 'inside' as const : undefined,
  }
}
