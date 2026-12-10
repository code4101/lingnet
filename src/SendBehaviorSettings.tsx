import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { activityRanges, type ActivityPreferences } from './sidebar-activity.ts'
import { api } from './client.ts'
import { shortcutModifier } from './keyboard-platform.ts'
import { HelpMark } from './HelpMark.tsx'
import { chatRetryMax, chatRetryMaxSeconds, type ChatRetryChanges, type ChatRetrySettings } from './chat-retry.ts'
import type { QuestionImageStyle } from './sidebar-preferences.ts'
import { defaultMessageGap, messageGapMax, messageGapMin, saveMessageGap, useMessageGap } from './message-spacing.ts'

type SendBehavior = 'queue' | 'steer'
// Both generations and all composers use the same browser preference.
const storageKey = 'lingnet:send-behavior'
const normalize = (value: string | null): SendBehavior => value === 'steer' ? 'steer' : 'queue'
function read() {
  try { return normalize(localStorage.getItem(storageKey)) } catch { return 'queue' }
}
let current = read()
const listeners = new Set<() => void>()
function publish(value: SendBehavior) {
  if (current === value) return
  current = value
  listeners.forEach(listener => listener())
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === null) publish(read())
})

export function useSendBehavior() {
  return useSyncExternalStore(subscribe, () => current)
}

type PermissionControl = 'show' | 'hide'
// 运行权限按钮默认展示；只有显式选择隐藏时才从会话栏移除。
const permissionStorageKey = 'lingnet:permission-control'
const readPermission = (): PermissionControl => {
  try { return localStorage.getItem(permissionStorageKey) === 'hide' ? 'hide' : 'show' } catch { return 'show' }
}
let currentPermission = readPermission()
const permissionListeners = new Set<() => void>()
function publishPermission(value: PermissionControl) {
  if (currentPermission === value) return
  currentPermission = value
  permissionListeners.forEach(listener => listener())
}
function subscribePermission(listener: () => void) {
  permissionListeners.add(listener)
  return () => { permissionListeners.delete(listener) }
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === permissionStorageKey || event.key === null) publishPermission(readPermission())
})

export function usePermissionControl() {
  return useSyncExternalStore(subscribePermission, () => currentPermission)
}

function SidebarSetting({ label, help, children }: { label: string; help: string; children: ReactNode }) {
  return <section aria-label={label}>
    <div className="sidebar-setting-caption"><HelpMark text={help} /><strong>{label}</strong></div>
    <div className="sidebar-setting-inputs">{children}</div>
  </section>
}

function SidebarNumber({ label, value, min, max, fallback, disabled, save }: {
  label: string; value: number; min: number; max: number; fallback: number; disabled?: boolean; save(value: number): void
}) {
  const [draft, setDraft] = useState<string>()
  return <input aria-label={label} type="number" min={min} max={max} step={1} value={draft ?? value} disabled={disabled}
    onChange={event => setDraft(event.currentTarget.value)} onKeyDown={event => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.currentTarget.blur()
      }
    }} onBlur={() => {
      if (draft === undefined) return
      setDraft(undefined)
      const parsed = draft.trim() ? Number(draft) : fallback
      const next = Math.min(max, Math.max(min, Math.round(Number.isFinite(parsed) ? parsed : fallback)))
      if (next !== value) save(next)
    }} />
}

function useRetrySettings(enabled: boolean) {
  const controller = useRef<AbortController>(undefined)
  const writing = useRef<AbortSignal>(undefined)
  const [settings, setSettings] = useState<ChatRetrySettings>()
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    const active = new AbortController()
    controller.current = active
    setSaving(false)
    void api.chatRetrySettings(active.signal).then(view => {
      if (!active.signal.aborted) setSettings(view)
    }).catch(reason => {
      if (!active.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取自动继续设置')
    })
    return () => { active.abort(); controller.current = undefined }
  }, [enabled, attempt])

  async function save(changes: ChatRetryChanges) {
    const signal = controller.current?.signal
    if (!settings || !signal || signal.aborted || writing.current === signal) return
    writing.current = signal
    setSaving(true)
    setError('')
    try {
      const next = await api.saveChatRetrySettings(settings.revision, changes, signal)
      if (!signal.aborted) setSettings(next)
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : '无法保存自动继续设置')
    } finally {
      if (writing.current === signal) writing.current = undefined
      if (!signal.aborted) setSaving(false)
    }
  }

  return { settings, error, saving: enabled && saving, save, reload() {
    setSettings(undefined)
    setError('')
    setAttempt(value => value + 1)
  } }
}

export function SidebarSettings({ preferences, save, sendAvailable, retryAvailable, imageStyle, setImageStyle, close }: {
  preferences: ActivityPreferences; save(next: Partial<ActivityPreferences>): void; sendAvailable: boolean; retryAvailable: boolean
  imageStyle: QuestionImageStyle; setImageStyle(value: QuestionImageStyle): void; close(): void
}) {
  const behavior = useSendBehavior()
  const permissionControl = usePermissionControl()
  const retry = useRetrySettings(retryAvailable)
  const messageGap = useMessageGap()
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  function change(value: SendBehavior) {
    try { localStorage.setItem(storageKey, value) } catch { /* This tab can use the preference in memory. */ }
    publish(value)
  }
  function changePermissionControl(value: PermissionControl) {
    try { localStorage.setItem(permissionStorageKey, value) } catch { /* This tab can use the preference in memory. */ }
    publishPermission(value)
  }
  return <dialog ref={dialog} className="folder-editor sidebar-settings" aria-labelledby="send-behavior-title" onCancel={event => {
    event.preventDefault()
    if (!retry.saving) close()
  }} onPointerDown={event => {
    // 点外围背景直接关闭；只认对话框矩形外的起点，避免框内留白误触。
    if (event.target !== event.currentTarget || retry.saving) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close()
  }}>
    <header><h2 id="send-behavior-title">会话栏设置</h2>
      <button type="button" className="icon" aria-label="关闭会话栏设置" disabled={retry.saving} onClick={close}><X size={16} /></button>
    </header>
    <div className="sidebar-settings-options">
      <SidebarSetting label="生命周期" help="细线表示会话在哪些时段工作。同一分组共用起点，从分组最早的记录起算，最长回看所选范围。">
        {activityRanges.map(({ hours, label }) => <label key={hours}>
          <input type="radio" name="lingnet-activity-range" checked={preferences.hours === hours} onChange={() => save({ hours })} />{label}
        </label>)}
      </SidebarSetting>
      <SidebarSetting label="统计" help="回复从提问计算到本轮结束。模型输出只计算生成和等待接口的时间，跳过工具执行。">
        <label title="从提问到本轮结束，包括等待工具的时间">
          <input type="radio" name="lingnet-activity-kind" checked={preferences.kind === 'turn'} onChange={() => save({ kind: 'turn' })} />回复
        </label>
        <label title="只统计模型生成及接口等待，跳过工具执行时间">
          <input type="radio" name="lingnet-activity-kind" checked={preferences.kind === 'model'} onChange={() => save({ kind: 'model' })} />模型输出
        </label>
      </SidebarSetting>
      <SidebarSetting label="转速" help="运行指示每圈的 token 数，数值越小转得越快。每圈最快 0.3 秒，最慢 4 秒。">
        <SidebarNumber label="转速（token/圈）" value={preferences.spin} min={1} max={1000} fallback={20} save={spin => save({ spin })} />
        <span>token/圈</span>
      </SidebarSetting>
      {sendAvailable && <SidebarSetting label="运行中发送" help={`本浏览器所有会话共用。排队：当前一轮完成后发送；引导：立即补充到当前一轮。不支持引导时仍排队；空闲时正常发送。${shortcutModifier}+Enter 仍可临时引导。`}>
        <label><input type="radio" name="lingnet-send" checked={behavior === 'queue'} onChange={() => change('queue')} />排队</label>
        <label><input type="radio" name="lingnet-send" checked={behavior === 'steer'} onChange={() => change('steer')} />引导</label>
      </SidebarSetting>}
      <SidebarSetting label="运行权限按钮" help="默认显示在会话栏。隐藏后不显示运行权限选择，已保存的档位继续生效；新会话使用分组默认或运行器默认权限。">
        <label><input type="radio" name="lingnet-permission-control" checked={permissionControl === 'show'} onChange={() => changePermissionControl('show')} />显示</label>
        <label><input type="radio" name="lingnet-permission-control" checked={permissionControl === 'hide'} onChange={() => changePermissionControl('hide')} />隐藏</label>
      </SidebarSetting>
      <SidebarSetting label="提问图片" help="文本标识：正文里的 [Image #n] 保持蓝色标识，悬停或点按预览原图；未被正文引用的图片同样以 [Image #n] 收尾，不展开图片。内联图片：图片直接展开在提问里。">
        <label><input type="radio" name="lingnet-image-style" checked={imageStyle === 'marker'} onChange={() => setImageStyle('marker')} />文本标识</label>
        <label><input type="radio" name="lingnet-image-style" checked={imageStyle === 'inline'} onChange={() => setImageStyle('inline')} />内联图片</label>
      </SidebarSetting>
      <SidebarSetting label="消息间距" help={`消息之间的额外留白。标准 ${defaultMessageGap}px；设为 0 可恢复紧凑排列。仅保存在本浏览器，不改变会话内容。`}>
        <SidebarNumber label="消息间距（像素）" value={messageGap} min={messageGapMin} max={messageGapMax}
          fallback={defaultMessageGap} save={saveMessageGap} /><span>px</span>
      </SidebarSetting>
      {retryAvailable && <>
        {/* 设置项先占位再填值，避免读取完成时对话框突然长高、最后一行跳出来。 */}
        <SidebarSetting label="自动继续" help="每次可恢复的故障后，按设定间隔在原线程继续。达到次数后换新线程交接。次数为 0 时，第一次符合条件的故障直接换新；已经安排的重试按原时间执行。">
          <span className="retry-field">
            <SidebarNumber label="自动继续次数" value={retry.settings?.limit ?? 0} min={0} max={chatRetryMax} fallback={0}
              disabled={!retry.settings || retry.saving} save={limit => void retry.save({ limit })} /><span>次</span>
          </span>
          <span className="retry-field">
            <span className="retry-delay-label">间隔</span><SidebarNumber label="重试间隔（秒）" value={retry.settings ? retry.settings.delayMs / 1000 : 60}
              min={1} max={chatRetryMaxSeconds} fallback={60} disabled={!retry.settings || retry.saving}
              save={seconds => void retry.save({ delayMs: seconds * 1000 })} /><span>秒</span>
          </span>
        </SidebarSetting>
        {retry.error && <p role="alert">{retry.error}{' '}
          <button type="button" onClick={retry.reload}>重试</button></p>}
      </>}
    </div>
  </dialog>
}
