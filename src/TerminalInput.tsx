import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { GripVertical } from 'lucide-react'
import { api, RequestError } from './client.ts'
import { commentTextLimit, type Session, type SessionRef, type TerminalDeliveryState, type TerminalModelControl, type TerminalQueueItem, type TerminalQueuePlacement, type TerminalQueueView, type TerminalRecoveryView } from './domain.ts'
import { nativeAttachmentSizes, withoutImageMarkers } from './attachments.ts'
import { terminalComposer, terminalComposerScope, terminalInputImages, terminalQueuedEdits,
  type TerminalDraft, type TerminalInputValue, type PendingTerminalInput, type SavedTerminalQueueEdit } from './local-drafts.ts'
import { initialPauseSchedule, PauseScheduleForm, scheduleTimestamp } from './PauseScheduleForm.tsx'
import { QueuePlanBanner } from './QueuePlanPanel.tsx'
import { TerminalComments, TerminalUnattachedComments } from './TerminalComments.tsx'
import { DraftAttachments } from './DraftAttachments.tsx'
import { QueuedAttachment } from './QueuedAttachment.tsx'
import { imageReference, remapImageReferences } from './terminal-image-references.ts'
import { TerminalQueueMessageEditor, type TerminalQueueEdit } from './TerminalQueueMessageEditor.tsx'
import { QueueEditRecoveryView } from './QueueEditRecovery.tsx'
import { QueueContextMenu, queueInteractive, selectedQueueText } from './QueueContextMenu.tsx'
import type { MessageMenuTarget } from './MessageActionMenu.tsx'
import { createLongPress } from './long-press.ts'
import { useSendBehavior } from './SendBehaviorSettings.tsx'

const noFiles: File[] = []

function omitImages(text: string, files: File[], inline: number[] | undefined, omit: ReadonlySet<number>) {
  const retained = files.map((_, index) => index + 1).filter(number => !omit.has(number))
  const newNumber = (number: number) => retained.indexOf(number) + 1
  return {
    text: remapImageReferences(text, files.length, retained),
    files: retained.map(number => files[number - 1]!),
    inline: inline?.filter(number => !omit.has(number)).map(newNumber),
  }
}

function legacyRequest(storage: string): { id: string; input: TerminalInputValue; imageCount?: number } | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storage) ?? 'null')
    if (typeof saved?.id === 'string' && (typeof saved.input?.key === 'string' ||
      (typeof saved.input?.text === 'string' && typeof saved.input.submit === 'boolean'))) return saved
  } catch { /* A browser without session storage has no older request to resume. */ }
}
const keys = [
  ['enter', '回车'], ['esc', 'Esc'], ['tab', 'Tab'], ['shift-tab', 'Shift+Tab'],
  ['up', '↑'], ['down', '↓'], ['left', '←'], ['right', '→'], ['ctrl-c', 'Ctrl+C'], ['backspace', '退格'],
  ...Array.from({ length: 10 }, (_, digit) => [String(digit), String(digit)]),
]
const queueLabels = { pending: '排队中', sending: '发往终端', confirming: '等待转录确认', uncertain: '待核对' }
const recoveryLabels = { resume: '原线程续接', renew: '更换原生线程', handoff: '新线程接替' }
const modelFields = [['model', '模型'], ['resource', '供应'], ['effort', '思考强度'], ['permission_mode', '权限模式'], ['cwd', '工作目录']] as const
const modelLabel = (settings: TerminalModelControl) => modelFields.flatMap(([key, label]) =>
  settings[key] === undefined ? [] : [label + ' ' + (settings[key] || '默认')]).join(' · ')
const terminalDragType = 'application/x-lingnet-terminal-queue'
const queueControl = (item: TerminalQueueItem) => !!(item.pause || item.modelControl)
const queueMenuRow = (item: TerminalQueueItem) => item.state === 'pending' && !item.editToken
const queueLabel = (item: TerminalQueueItem) => item.pause ? '暂停器' : item.modelControl
  ? modelLabel(item.modelControl) : withoutImageMarkers(item.text).trim().split('\n')[0]?.slice(0, 36) || item.images?.[0] || '终端输入'

function queuedImages(target: SessionRef, item: TerminalQueueItem) {
  return (item.images ?? []).map((name, slot) => {
    const digest = item.imageDigests?.[slot]
    return { name, previewUrl: digest ? api.terminalQueueImageUrl(target, item.id, slot, digest) : undefined }
  })
}

const terminalEditRecovery = {
  journal: terminalQueuedEdits,
  save(target: SessionRef, edit: SavedTerminalQueueEdit) {
    const { token, item, text, retain, files, operation, revision } = edit
    return api.editTerminalQueue(target, item, token, { action: 'save', text, retain, imageNumbering: 'final', operation, revision }, files)
  },
  release: (target: SessionRef, edit: SavedTerminalQueueEdit) => api.editTerminalQueue(target, edit.item, edit.token, { action: 'cancel' }),
  originalFiles: (edit: SavedTerminalQueueEdit) => edit.retain.map(slot => edit.originalImages[slot]!),
}

function sameEdit(left: SavedTerminalQueueEdit, right: TerminalQueueEdit) {
  return left.text === right.text && left.retain.length === right.retain.length && left.files.length === right.files.length &&
    left.retain.every((slot, index) => slot === right.retain[index]) && left.files.every((file, index) => file === right.files[index])
}

function TerminalQueuedContent({ target, item, edit }: { target: SessionRef; item: TerminalQueueItem; edit?: () => void }) {
  const images = queuedImages(target, item)
  const body = withoutImageMarkers(item.text).trim()
  return <>
    {body && <p className="terminal-queued-text" title={edit ? '双击编辑' : undefined}
      onMouseDown={edit ? event => {
        if (event.button === 0 && event.detail === 2 && !(event.target instanceof Element && event.target.closest('button,a'))) {
          event.preventDefault()
        }
      } : undefined} onDoubleClick={edit ? event => {
        event.preventDefault()
        const selection = window.getSelection()
        if (selection && (event.currentTarget.contains(selection.anchorNode) || event.currentTarget.contains(selection.focusNode))) {
          selection.removeAllRanges()
        }
        edit()
      } : undefined}>{body}</p>}
    {!!images.length && <div className="queued-file-list" role="group" aria-label="终端待发附件">
      {images.map((file, slot) => <QueuedAttachment key={slot} file={file} />)}
    </div>}
  </>
}

function ControlPosition({ items, placement, disabled, change }: {
  items: TerminalQueueItem[]; placement?: TerminalQueuePlacement; disabled: boolean
  change: (placement?: TerminalQueuePlacement) => void
}) {
  if (!items.length) return null
  return <label>插入位置<select disabled={disabled} value={placement ? `${placement.side}:${placement.anchor}` : ''}
    onChange={event => {
      const [side, anchor] = event.target.value.split(':')
      change(anchor && (side === 'before' || side === 'after') ? { anchor, side } : undefined)
    }}>
    <option value="">队尾</option>
    {items.map(item => <optgroup key={item.id} label={queueLabel(item)}>
      <option value={`before:${item.id}`}>{queueLabel(item)}之前</option>
      <option value={`after:${item.id}`}>{queueLabel(item)}之后</option>
    </optgroup>)}
  </select></label>
}

export function TerminalInput({ session, owner, open = true }: { session: Session; owner?: string; open?: boolean }) {
  const { ai, id } = session
  const scope = terminalComposerScope(session, owner)
  const legacyStorage = 'lingnet:terminal:' + JSON.stringify([owner, id])
  const [draft, setDraft] = useState<TerminalDraft>()
  const [pending, setPending] = useState<PendingTerminalInput>()
  const [ready, setReady] = useState(false)
  const draftWrite = useRef<Promise<unknown> | undefined>(undefined)
  const pendingText = pending && 'text' in pending.input ? pending.input : undefined
  const text = pendingText?.text ?? draft?.text ?? ''
  const files = (pendingText ? pending?.files : draft?.files) ?? noFiles
  const [key, setKey] = useState('enter')
  const [status, setStatus] = useState<TerminalDeliveryState | null>()
  const [queue, setQueue] = useState<TerminalQueueView>()
  const [queueConnected, setQueueConnected] = useState(false)
  const [queueMenu, setQueueMenu] = useState<{ row?: string; target: MessageMenuTarget }>()
  const terminalQueueRef = useRef<HTMLOListElement>(null)
  const [queuePress] = useState(createLongPress)
  const [pauseEditor, setPauseEditor] = useState<{ id: string; when: string; edit: boolean; placement?: TerminalQueuePlacement }>()
  const [modelEditor, setModelEditor] = useState<{ id: string; settings: TerminalModelControl; edit: boolean; placement?: TerminalQueuePlacement }>()
  const [commentEditor, setCommentEditor] = useState<{
    item: string; id: string; remark: string; tag: string; action: 'create' | 'edit'
  }>()
  const [messageEditor, setMessageEditor] = useState<{
    id: string; token: string; text: string; revision?: string; originalImages: ReturnType<typeof queuedImages>
    saved?: SavedTerminalQueueEdit
  }>()
  const [recovery, setRecovery] = useState<TerminalRecoveryView | null>()
  const [busy, setBusy] = useState(false)
  const runningAction = useRef(false)
  const [error, setError] = useState('')
  useEffect(() => terminalComposer.subscribe(scope, setPending), [scope])
  const input = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const sendBehavior = useSendBehavior()
  const waiting = session.terminalState === 'waiting'
  const running = session.terminalState ? session.terminalState === 'running' || session.terminalState === 'shell' : session.status === 'busy'
  const placeholder = (running ? (sendBehavior === 'steer' ? '运行中发送将引导当前一轮；' : '运行中发送会排队；') :
    waiting ? '等待确认，发送会排队；' : '') +
    `发给「${session.name || '终端'}」，回车发送，Shift+回车换行，可粘贴图片`

  const resizeInput = useCallback(() => {
    const field = input.current
    if (!field?.clientWidth) return
    const atEnd = field.selectionStart === field.value.length && field.selectionEnd === field.value.length
    const scroll = field.scrollTop
    const borders = field.offsetHeight - field.clientHeight
    field.style.height = '0px'
    field.style.height = `${field.scrollHeight + borders}px`
    // 输入到 max-height 后，恢复旧 scrollTop 会把光标所在行留在裁切处；末尾输入时贴底。
    field.scrollTop = atEnd ? field.scrollHeight : scroll
  }, [])
  useLayoutEffect(resizeInput, [resizeInput, text, placeholder, open])
  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    let width = field.getBoundingClientRect().width
    const observer = new ResizeObserver(() => {
      const available = field.getBoundingClientRect().width
      if (available === width) return
      width = available
      resizeInput()
    })
    observer.observe(field)
    return () => observer.disconnect()
  }, [resizeInput])

  useEffect(() => {
    let current = true
    async function restore() {
      try {
        let state = await terminalComposer.read(scope)
        const legacy = ai === 'claude-code' ? legacyRequest(legacyStorage) : undefined
        if (!current) return
        if (legacy && (!state.pending || state.pending.id === legacy.id)) {
          if (!state.pending) {
            const images = legacy.imageCount ? await terminalInputImages.read(legacy.id) : noFiles
            if (images?.length === (legacy.imageCount ?? 0)) {
              const previousDraft = 'text' in legacy.input ? { revision: legacy.id, text: legacy.input.text, files: images } : undefined
              await terminalComposer.begin(scope, { id: legacy.id, input: legacy.input, files: images,
                draftRevision: previousDraft?.revision }, previousDraft)
            }
            state = await terminalComposer.read(scope)
            if (!state.pending) throw new Error('待确认的终端图片未能恢复')
          }
          if (state.pending?.id === legacy.id) {
            try { sessionStorage.removeItem(legacyStorage) } catch { /* The migrated request already has its original ID. */ }
            if (legacy.imageCount) void terminalInputImages.remove(legacy.id).catch(() => {})
          }
        }
        if (current) { setDraft(state.draft); setPending(state.pending); setReady(true) }
      } catch (failure) {
        if (current) setError(failure instanceof Error ? failure.message : '无法读取此终端的浏览器草稿')
      }
    }
    void restore()
    return () => { current = false }
  }, [ai, scope, legacyStorage])

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const [state, items, resume] = await Promise.allSettled([
      api.terminalDelivery({ ai, id }, signal), api.terminalQueue({ ai, id }, signal), api.terminalRecovery({ ai, id }, signal),
    ])
    if (signal?.aborted) return
    setStatus(state.status === 'fulfilled' ? state.value : undefined)
    setQueueConnected(items.status === 'fulfilled')
    if (items.status === 'fulfilled') setQueue(items.value)
    if (resume.status === 'fulfilled') setRecovery(resume.value)
  }, [ai, id])
  const refreshEditedQueue = useCallback(() => { void refresh() }, [refresh])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function update() {
      try { await refresh(controller.signal) }
      finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void update(), 2500)
      }
    }
    void update()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [open, refresh])

  async function run(operation: () => Promise<unknown>) {
    if (busy || runningAction.current) return
    runningAction.current = true
    setBusy(true)
    setError('')
    try { await operation() }
    catch (failure) { setError(failure instanceof Error ? failure.message : '终端操作失败') }
    finally {
      await refresh()
      runningAction.current = false
      setBusy(false)
    }
  }
  function beginMessageEdit(item: TerminalQueueItem, restored?: SavedTerminalQueueEdit) {
    if (messageEditor || item.state !== 'pending' || item.pause || item.modelControl) return
    void run(async () => {
      let saved = (await terminalQueuedEdits.list(scope, session)).find(edit => edit.item === item.id)
      if (restored && saved?.operation !== restored.operation) throw new Error('本机改稿已变化，请先核对')
      if (saved && (item.editRevision !== saved.revision || (item.editToken && item.editToken !== saved.token))) {
        throw new Error('原终端消息或编辑状态已变化，请在“查看改稿”中核对。')
      }
      const token = item.editToken ?? crypto.randomUUID()
      await api.editTerminalQueue({ ai, id }, item.id, token, { action: 'start' })
      try {
        const current = await api.terminalQueue({ ai, id })
        const protectedItem = current.items.find(row => row.id === item.id && row.editToken === token)
        if (!protectedItem || (saved && protectedItem.editRevision !== saved.revision)) {
          throw new Error('终端编辑状态已变化，请重新打开')
        }
        if (saved && saved.token !== token) {
          const next = { ...saved, token, operation: crypto.randomUUID() }
          await terminalQueuedEdits.store(scope, session, next, saved.operation)
          saved = next
        }
        setQueue(current)
        setMessageEditor({ id: item.id, token, text: protectedItem.text, revision: protectedItem.editRevision,
          originalImages: queuedImages(session, protectedItem), saved })
      } catch (problem) {
        if (!item.editToken) await api.editTerminalQueue(session, item.id, token, { action: 'cancel' }).catch(() => {})
        throw problem
      }
    })
  }
  function saveMessageEdit(draft: TerminalQueueEdit, keep = false) {
    if (!messageEditor) return
    void run(async () => {
      const { id: item, token, revision, saved } = messageEditor
      if (revision) {
        const edit = saved && sameEdit(saved, draft) ? saved : { ...draft, item, token, revision, operation: crypto.randomUUID(),
          originalText: messageEditor.text, originalImages: messageEditor.originalImages.map(file => file.name) }
        await terminalQueuedEdits.store(scope, session, edit, saved?.operation)
        setMessageEditor({ ...messageEditor, saved: edit })
        if (!keep) {
          await terminalEditRecovery.save(session, edit)
          await terminalQueuedEdits.remove(scope, session, edit).catch(() => {})
        }
      } else {
        const { text, retain, files } = draft
        await api.editTerminalQueue(session, item, token, { action: 'save', text, retain, imageNumbering: 'final' }, files)
      }
      setMessageEditor(undefined)
    })
  }
  function updateDraft(text: string, files: File[], inlineImages = draft?.inlineImages) {
    const next = text || files.length ? { revision: crypto.randomUUID(), text, files, inlineImages } : undefined
    setDraft(next)
    draftWrite.current = terminalComposer.save(scope, next).catch(() => {
      setError('终端草稿未能保存在浏览器')
    })
  }
  async function settle(receipt: string, delivered: boolean) {
    const state = await terminalComposer.settle(scope, receipt, delivered)
    setPending(state.pending)
    setDraft(state.draft)
  }
  function addFiles(selected: File[], at?: number) {
    const images = at === undefined ? selected : selected.filter(file => file.type.startsWith('image/'))
    if (!ready || !images.length || busy || pending) return
    const next = [...files, ...images]
    try { nativeAttachmentSizes(next) }
    catch (error) { setError((error as Error).message); return }
    setError('')
    if (at === undefined) { updateDraft(text, next); return }
    const existing = new Set([...text.matchAll(imageReference)].map(match => Number(match[1])))
    const inline = images.map((_, index) => files.length + index + 1)
    const tags = inline.filter(number => !existing.has(number)).map(number => `[Image #${number}]`).join('')
    const message = text.slice(0, at) + tags + text.slice(at)
    if (message.length > 32000) { setError('终端输入超过长度限制'); return }
    updateDraft(message, next, [...draft?.inlineImages ?? [], ...inline])
    requestAnimationFrame(() => {
      const field = input.current
      if (field?.value !== message) return
      field.focus()
      field.setSelectionRange(at + tags.length, at + tags.length)
    })
  }
  function send(input: TerminalInputValue) {
    if (!ready || busy) return
    void run(async () => {
      await draftWrite.current
      let request: PendingTerminalInput
      if (pending) {
        const state = await terminalComposer.read(scope)
        if (state.pending?.id !== pending.id) {
          setPending(state.pending)
          setDraft(state.draft)
          return
        }
        request = state.pending
      } else {
        const id = crypto.randomUUID()
        const snapshot = 'text' in input && unreferenced.size ? omitImages(input.text, files, draft?.inlineImages, unreferenced) : undefined
        request = await terminalComposer.begin(scope, { id, input: snapshot && 'text' in input ? { ...input, text: snapshot.text } : input,
          files: 'text' in input ? snapshot?.files ?? files : noFiles,
          draftRevision: 'text' in input ? draft?.revision : undefined }, draft)
        setPending(request)
        if (request.id !== id) return
      }
      try {
        if ('text' in request.input && request.input.queued) {
          await api.enqueueTerminal({ ai, id }, request.id, request.input.text, request.files, request.input.guide)
        }
        else await api.terminalInput({ ai, id }, request.id, request.input, request.files)
      }
      catch (error) {
        // Validation happens before a receipt can be claimed.
        if (error instanceof RequestError && [400, 412, 422].includes(error.status)) await settle(request.id, false)
        throw error
      }
      await settle(request.id, true)
    })
  }
  function review(receipt: string, delivered: boolean) {
    void run(async () => {
      await api.terminalReview({ ai, id }, receipt, delivered)
      if (delivered) await settle(receipt, true)
    })
  }

  const blocked = !ready || busy || status !== null
  const referenced = new Set([...text.matchAll(imageReference)].map(match => Number(match[1])))
  const unreferenced = new Set(draft?.inlineImages?.filter(number => !referenced.has(number)))
  const hasMessage = !!text.trim() || files.length > unreferenced.size
  function handleInputKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.stopPropagation()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      if (event.repeat || blocked || pending || !hasMessage) return
      const guide = running && (event.ctrlKey || event.metaKey || sendBehavior === 'steer')
      send({ text: text.trim(), submit: true, queued: true, guide: guide ? true : undefined })
    } else if (event.key === 'Escape' && (running || waiting)) {
      event.preventDefault()
      if (!event.repeat && !text && !files.length && !blocked && !pending) send({ key: 'esc' })
    }
  }
  const terminalItems = queue?.items ?? []
  const movable = terminalItems.filter(item => item.state === 'pending')
  const planCount = movable.filter(item => !queueControl(item) && !item.editToken && !item.guide).length
  const hasPlanning = queue?.autoPlan !== undefined
  const queueHasRows = terminalItems.length > 0
  const closeQueueMenu = useCallback(() => setQueueMenu(undefined), [])
  const menuItem = queueMenu?.row ? queue?.items.find(item => item.id === queueMenu.row && queueMenuRow(item)) : undefined
  const showQueueMenu = open && !busy && (queueMenu?.row ? !!menuItem : hasPlanning)
  useEffect(() => {
    const list = terminalQueueRef.current
    if (!list) return
    list.addEventListener('touchend', queuePress.preventClickOnRelease, { passive: false })
    return () => {
      list.removeEventListener('touchend', queuePress.preventClickOnRelease)
      queuePress.cancel()
    }
  }, [queueHasRows, queuePress])
  useEffect(() => {
    if (!showQueueMenu) closeQueueMenu()
    if (!open) queuePress.cancel()
  }, [closeQueueMenu, open, queuePress, showQueueMenu])
  useEffect(() => {
    if (pauseEditor?.edit && queue && !queue.items.some(item => item.id === pauseEditor.id && item.state === 'pending')) {
      setPauseEditor(undefined)
    }
  }, [pauseEditor, queue])

  function queueMenuTrigger(element: Element, host: HTMLElement) {
    if (!open || busy || element.closest(queueInteractive + ', form')) return
    const textElement = element.closest('.terminal-queued-text, .queued-text')
    if (textElement && selectedQueueText(textElement)) return
    const row = element.closest<HTMLElement>('[data-terminal-item]')
    if (!row) return hasPlanning ? { trigger: host } : undefined
    const item = queue?.items.find(item => item.id === row.dataset.terminalItem && queueMenuRow(item))
    if (!item || (pauseEditor?.edit && pauseEditor.id === item.id) || (modelEditor?.edit && modelEditor.id === item.id)) return
    return { trigger: row, row: item.id }
  }

  function openQueueMenu(element: Element, host: HTMLElement, point?: { x: number; y: number }) {
    const anchor = queueMenuTrigger(element, host)
    if (!anchor) { closeQueueMenu(); return false }
    const { trigger, row } = anchor
    const rect = trigger.getBoundingClientRect()
    setQueueMenu({ row, target: { id: row ?? 'terminal-queue', trigger, anchor: !!row || !point,
      ...(point ?? { x: rect.left, y: rect.bottom }) } })
    return true
  }
  const queueMenuEvents = {
    onContextMenu(event: MouseEvent<HTMLElement>) {
      if (event.defaultPrevented || !(event.target instanceof Element)) return
      if (event.nativeEvent.isTrusted && queueMenuTrigger(event.target, event.currentTarget)) queuePress.nativeContextMenu()
      if (openQueueMenu(event.target, event.currentTarget, { x: event.clientX, y: event.clientY })) event.preventDefault()
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== 'ContextMenu' && (event.key !== 'F10' || !event.shiftKey)) return
      if (event.target instanceof Element && openQueueMenu(event.target, event.currentTarget)) event.preventDefault()
    },
  }

  function addQueueComment(item: TerminalQueueItem) {
    setCommentEditor({ item: item.id, id: crypto.randomUUID(), remark: '', tag: '', action: 'create' })
  }

  function setQueuePlan(action: 'start' | 'dismiss' | 'configure') {
    void run(() => api.terminalQueuePlan(session, action === 'configure' ? { action, enabled: !queue?.autoPlan } : { action }))
  }

  function beginPauseSchedule(item: TerminalQueueItem) {
    if (busy || item.state !== 'pending' || !item.pause) return
    setPauseEditor({ id: item.id, when: initialPauseSchedule(item.pause.resumeAt), edit: true })
  }

  function savePauseSchedule(previous?: number | null) {
    if (!pauseEditor) return
    void run(async () => {
      const when = scheduleTimestamp(pauseEditor.when, previous)
      if (when !== null && !Number.isFinite(when)) throw new Error('预约继续时间无效')
      await api.setTerminalPauseControl({ ai, id }, pauseEditor.id, when, pauseEditor.edit, pauseEditor.placement)
      setPauseEditor(undefined)
    })
  }

  function move(item: string, anchor: string, side: TerminalQueuePlacement['side']) {
    if (item !== anchor && movable.some(row => row.id === item) && movable.some(row => row.id === anchor)) {
      void run(() => api.moveTerminalQueue({ ai, id }, item, { anchor, side }))
    }
  }
  function drop(item: string, row: HTMLElement, y: number) {
    const { top, height } = row.getBoundingClientRect()
    if (row.dataset.terminalItem) move(item, row.dataset.terminalItem, y < top + height / 2 ? 'before' : 'after')
  }
  return <section className="terminal-input" aria-label="终端输入" onDragOver={event => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault()
  }} onDrop={event => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    addFiles(Array.from(event.dataTransfer.files), input.current?.selectionStart ?? text.length)
  }}>
    {recovery && <div role="status">
      <p>{recovery.manual ? (recovery.phase === 'renew' ? '终端换新' : '发送交接记录') : recoveryLabels[recovery.phase]}
        {recovery.phase === 'resume' && recovery.retries > 0 ? ' · 第 ' + recovery.retries + ' 次' : ''}
        {' · '}{recovery.state === 'review' ? '输入待核对' : recovery.state === 'disabled' ? '自动续流未启用'
          : recovery.state === 'waiting' ? '等待终端结果' : '等待自动执行'}</p>
      {recovery.issue && <p>{recovery.issue}</p>}
      {recovery.state === 'review' && <div>
        {(!recovery.issue || recovery.needsReceipt) && <>
          <button disabled={busy} onClick={() => void run(() => api.reviewTerminalRecovery({ ai, id }, recovery.id, true))}>
            {recovery.manual ? '换新输入已送达' : '续流输入已送达'}</button>
          <button disabled={busy} onClick={() => void run(() => api.reviewTerminalRecovery({ ai, id }, recovery.id, false))}>
            {recovery.manual ? '换新输入未送达' : '续流输入未送达'}</button>
        </>}
        {recovery.manual && !recovery.needsReceipt && <button disabled={busy}
          onClick={() => void run(() => api.cancelTerminalRenewal({ ai, id }, recovery.id))}>结束换新</button>}
      </div>}
    </div>}
    {queue?.paused && <div className="queue-paused" role="status">
      <span>队列已暂停</span>
      {!busy && <button type="button" onClick={() => void run(() => api.pauseTerminalQueue({ ai, id }, false))}>继续</button>}
    </div>}
    {queue?.settings && <p>会话设置 · {modelLabel(queue.settings)}</p>}
    <QueuePlanBanner plan={queue?.plan} automatic={!!queue?.autoPlan} readonly={busy}
      dismiss={() => setQueuePlan('dismiss')} />
    {modelEditor && <form onSubmit={event => {
      event.preventDefault()
      void run(async () => {
        await api.setTerminalModelControl({ ai, id }, modelEditor.id, modelEditor.settings, modelEditor.edit, modelEditor.placement)
        setModelEditor(undefined)
      })
    }}>
      {modelFields.map(([key, label]) => <label key={key}>{label}<input value={modelEditor.settings[key] ?? ''}
        placeholder={modelEditor.settings[key] === '' ? '默认' : '保持当前'} disabled={busy}
        onChange={event => setModelEditor({ ...modelEditor, settings: { ...modelEditor.settings, [key]: event.target.value } })} /></label>)}
      {!modelEditor.edit && <ControlPosition items={movable} placement={modelEditor.placement} disabled={busy}
        change={placement => setModelEditor({ ...modelEditor, placement })} />}
      <button disabled={busy || !Object.keys(modelEditor.settings).length} type="submit">保存模型控制</button>
      <button disabled={busy} type="button" onClick={() => setModelEditor(undefined)}>取消</button>
    </form>}
    {queueHasRows && <ol ref={terminalQueueRef} aria-label="终端发件箱" {...queueMenuEvents}
      onTouchStart={event => {
        if (event.target instanceof Element && queueMenuTrigger(event.target, event.currentTarget)) queuePress.touchStart(event.nativeEvent)
      }} onTouchMove={event => queuePress.touchMove(event.nativeEvent)} onTouchEnd={queuePress.cancel} onTouchCancel={queuePress.cancel}
      onClickCapture={queuePress.click} onDoubleClickCapture={queuePress.doubleClick}>
      {terminalItems.map(item => <li key={item.id} data-terminal-item={item.id} tabIndex={queueMenuRow(item) ? 0 : undefined}
        onDragOver={event => {
          if (!busy && item.state === 'pending' && event.dataTransfer.types.includes(terminalDragType)) event.preventDefault()
        }} onDrop={event => {
          if (!event.dataTransfer.types.includes(terminalDragType)) return
          event.preventDefault()
          drop(event.dataTransfer.getData(terminalDragType), event.currentTarget, event.clientY)
        }}>
        {item.state === 'pending' && movable.length > 1 && <button type="button" className="terminal-queue-handle"
          aria-label={'调整顺序 ' + queueLabel(item)} title="拖动排序，也可用上下方向键" disabled={busy} draggable={!busy}
          onDragStart={event => { event.dataTransfer.setData(terminalDragType, item.id); event.dataTransfer.effectAllowed = 'move' }}
          onPointerDown={event => {
            if (event.pointerType !== 'mouse') event.currentTarget.setPointerCapture(event.pointerId)
          }} onPointerUp={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
            const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-terminal-item]')
            if (row) drop(item.id, row, event.clientY)
          }} onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            const earlier = event.key === 'ArrowUp'
            const neighbor = movable[movable.indexOf(item) + (earlier ? -1 : 1)]
            if (neighbor) move(item.id, neighbor.id, earlier ? 'before' : 'after')
          }}><GripVertical size={15} aria-hidden="true" /></button>}
        {item.guide && <small>引导</small>}
        {item.pause && (pauseEditor?.edit && pauseEditor.id === item.id ?
          <PauseScheduleForm when={pauseEditor.when} change={when => setPauseEditor({ ...pauseEditor, when })}
            save={() => savePauseSchedule(item.pause?.resumeAt)} cancel={() => setPauseEditor(undefined)} busy={busy} /> :
          <div className="queue-pause-summary">
            <span className="queued-text" onDoubleClick={() => beginPauseSchedule(item)}>
              暂停器 · {item.pause.resumeAt ? new Date(item.pause.resumeAt).toLocaleString('zh-CN') : '手动继续'}</span>
            {item.state === 'pending' && <button className="queue-pause-appointment" type="button" disabled={busy}
              onClick={() => beginPauseSchedule(item)}>预约</button>}
          </div>)}
        {item.modelControl && <p>模型控制 · {modelLabel(item.modelControl)}</p>}
        {messageEditor?.id === item.id ? <TerminalQueueMessageEditor key={messageEditor.token} text={messageEditor.text}
          originals={messageEditor.originalImages} restored={messageEditor.saved} busy={busy} failed={!!error}
          keepDraft={error && messageEditor.saved ? draft => saveMessageEdit(draft, true) : undefined}
          save={saveMessageEdit} cancel={() => void run(async () => {
            await api.editTerminalQueue({ ai, id }, item.id, messageEditor.token, { action: 'cancel' })
            if (messageEditor.saved) await terminalQueuedEdits.remove(scope, session, messageEditor.saved)
            setMessageEditor(undefined)
          })} /> : <TerminalQueuedContent target={session} item={item}
          edit={!busy && !messageEditor && item.state === 'pending' && !item.pause && !item.modelControl ? () => beginMessageEdit(item) : undefined} />}
        <TerminalComments comments={item.comments} label="排队批注"
          edit={busy ? undefined : comment => setCommentEditor({ item: item.id, id: comment.id, remark: comment.remark,
            tag: comment.tag, action: 'edit' })}
          remove={busy ? undefined : comment => void run(() => api.changeTerminalQueueComment(
            { ai, id }, item.id, comment, { action: 'remove' },
          ))} />
        {!queueControl(item) && !commentEditor && <button type="button" disabled={busy}
          onClick={() => addQueueComment(item)}>添加批注</button>}
        <small>{item.editToken ? '编辑中' : queueLabels[item.state]}</small>
        {item.legacyReview && <p>{item.legacyReview.detail}</p>}
        {item.state === 'pending' && <>
          {!item.pause && !item.modelControl && !messageEditor && <button type="button" disabled={busy}
            onClick={() => beginMessageEdit(item)}>{item.editToken ? '继续编辑' : '编辑消息'}</button>}
          {!item.pause && !item.modelControl && !item.guide && !item.editToken && <button type="button" disabled={busy}
            onClick={() => void run(() => api.guideTerminalQueue({ ai, id }, item.id))}>转为引导</button>}
          {item.modelControl && <button disabled={busy} onClick={() => setModelEditor({
            id: item.id, settings: item.modelControl!, edit: true,
          })}>调整模型设置</button>}
          {messageEditor?.id !== item.id && <button disabled={busy} onClick={() => void run(() => api.removeTerminalQueue({ ai, id }, item.id))}>
            {item.pause ? '移除暂停器' : item.modelControl ? '移除模型控制' : '移除'}
          </button>}
        </>}
        {item.state === 'uncertain' && <div>
          <button disabled={busy} onClick={() => void run(() => api.reviewTerminalQueue({ ai, id }, item.id, true))}>
            {item.legacyReview?.retryable === false ? '标记已处理' : '队列已送达'}
          </button>
          {item.legacyReview?.retryable !== false && <button disabled={busy}
            onClick={() => void run(() => api.reviewTerminalQueue({ ai, id }, item.id, false))}>队列确认未送达</button>}
        </div>}
      </li>)}
    </ol>}
    {queueMenu && showQueueMenu && <QueueContextMenu target={queueMenu.target} close={closeQueueMenu}
      item={menuItem && { id: menuItem.id, control: queueControl(menuItem) }} canSetModel={!modelEditor}
      comment={menuItem && !queueControl(menuItem) && !commentEditor ? () => addQueueComment(menuItem) : undefined}
      add={({ kind, anchor, side }) => {
        const id = crypto.randomUUID()
        const placement = { anchor, side }
        if (kind === 'pause') void run(() => api.setTerminalPauseControl(session, id, null, false, placement))
        else setModelEditor({ id, settings: queue?.settings ?? (session.model ? { model: session.model } : {}), edit: false, placement })
      }} remove={() => { if (menuItem) void run(() => api.removeTerminalQueue(session, menuItem.id)) }}
      planning={hasPlanning ? { count: planCount, running: queue?.plan?.state === 'running', automatic: !!queue?.autoPlan,
        start: () => setQueuePlan('start'), toggle: () => setQueuePlan('configure') } : undefined} />}
    <QueueEditRecoveryView {...terminalEditRecovery} key={scope} scope={scope} target={session} editing={messageEditor?.id}
      writable={open && !!queue} online={queueConnected} changed={refreshEditedQueue}
      queue={queue?.items.map(item => ({ id: item.id, text: item.text, editable: item.state === 'pending' && !item.pause && !item.modelControl })) ?? []}
      restore={edit => {
        const row = queue?.items.find(item => item.id === edit.item)
        if (row) beginMessageEdit(row, edit)
      }} />
    {commentEditor && <form onSubmit={event => {
      event.preventDefault()
      void run(async () => {
        const { item, id: comment, remark, tag, action } = commentEditor
        await api.changeTerminalQueueComment({ ai, id }, item, comment, { action, remark, tag })
        setCommentEditor(undefined)
      })
    }}>
      <label>批注<textarea aria-label="批注" autoFocus value={commentEditor.remark} maxLength={commentTextLimit} disabled={busy}
        onChange={event => setCommentEditor({ ...commentEditor, remark: event.target.value })} /></label>
      <label>标签<input aria-label="标签" value={commentEditor.tag} maxLength={40} disabled={busy}
        onChange={event => setCommentEditor({ ...commentEditor, tag: event.target.value })} /></label>
      <button type="submit" disabled={busy || !commentEditor.remark.trim()}>保存批注</button>
      <button type="button" disabled={busy} onClick={() => setCommentEditor(undefined)}>取消</button>
    </form>}
    <TerminalUnattachedComments items={queue?.unattachedComments} />
    {status?.state === 'sending' && <p role="status">终端输入正在发送</p>}
    {status?.state === 'uncertain' && <div>
      <p role="status">送达情况待核对，请查看上方屏幕</p>
      <button disabled={busy} onClick={() => review(status.id, true)}>已送达</button>
      <button disabled={busy} onClick={() => review(status.id, false)}>确认未送达</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    <textarea ref={input} className="terminal-composer-text" rows={1} placeholder={placeholder}
      aria-label="终端文本" value={text} maxLength={32000} readOnly={blocked || !!pending}
      onChange={event => updateDraft(event.target.value, files)}
      onKeyDown={handleInputKey} onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={() => { composing.current = false }} onBlur={() => { composing.current = false }}
      onPaste={event => {
        const files = Array.from(event.clipboardData.files)
        if (!files.some(file => file.type.startsWith('image/'))) return
        event.preventDefault()
        addFiles(files, event.currentTarget.selectionStart)
      }} />
    {!pending && <input type="file" aria-label="终端图片" accept="image/png,image/jpeg,image/webp,image/gif" multiple disabled={!ready || busy}
      onChange={event => { addFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '' }} />}
    <DraftAttachments files={files} terminal active={open} disabled={busy} inlineImages={pending ? undefined : draft?.inlineImages}
      remove={pending ? undefined : index => {
        const next = omitImages(text, files, draft?.inlineImages, new Set([index + 1]))
        updateDraft(next.text, next.files, next.inline ?? [])
      }} />
    {pending ? <button disabled={blocked} onClick={() => send(pending.input)}>重试本次输入</button> : <div>
      <button disabled={blocked || !hasMessage} onClick={() => send({ text, submit: false })}>仅粘贴</button>
      <button disabled={blocked || !hasMessage} onClick={() => send({ text, submit: true })}>发送到终端</button>
      <button disabled={!ready || busy || !hasMessage} onClick={() => send({ text, submit: true, queued: true })}>加入终端发件箱</button>
      <button disabled={!ready || busy || waiting || !hasMessage} onClick={() => send({ text, submit: true, queued: true, guide: true })}>引导终端</button>
    </div>}
    {!pending && <div>
      <select aria-label="终端按键" value={key} disabled={blocked} onChange={event => setKey(event.target.value)}>
        {keys.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
      </select>
      <button disabled={blocked} onClick={() => send({ key })}>按键</button>
    </div>}
  </section>
}
