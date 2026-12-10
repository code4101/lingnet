import { useEffect, useId, useState } from 'react'
import { api } from './client.ts'
import { harnessLabel } from './domain.ts'
import { peerPermissions, peerRoles, type PeerDeviceConfig, type PeerDeviceView } from './peer-device.ts'

const stateLabels = { available: '可接待', degraded: '运行器不可用', disabled: '已暂停接待' }
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

export function PeerDeviceSettings({ token, changed }: { token: string; changed(view: PeerDeviceView): void }) {
  const endpointHint = useId()
  const receptionHint = useId()
  const [view, setView] = useState<PeerDeviceView>()
  const [draft, setDraft] = useState<Partial<PeerDeviceConfig>>({})
  const [shareDraft, setShareDraft] = useState<string>()
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const client = api.peerDirectory(token)
  const restartingPid = view?.service?.restartRequestedAt == null ? undefined : view.service.pid

  useEffect(() => {
    const request = new AbortController()
    void api.peerDirectory(token).device(request.signal).then(next => {
      if (!request.signal.aborted) update(next)
    }).catch(error => {
      if (!request.signal.aborted) setError(error.message)
    })
    return () => request.abort()
  }, [attempt, token])

  useEffect(() => {
    if (restartingPid === undefined) return
    const request = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        const next = await api.peerDirectory(token).device(request.signal)
        if (request.signal.aborted) return
        setView(next)
        if (next.service?.pid !== restartingPid) {
          setNotice('灵网服务已重新连接')
          return
        }
      } catch { /* The old service may disconnect before the new listener is available. */ }
      if (!request.signal.aborted) timer = setTimeout(check, 750)
    }
    timer = setTimeout(check, 750)
    return () => { request.abort(); clearTimeout(timer) }
  }, [restartingPid, token])

  async function run(task: () => Promise<void>) {
    if (busy) return
    setError('')
    setNotice('')
    setBusy(true)
    try { await task() }
    catch (error) { setError(error instanceof Error ? error.message : '设备设置操作失败') }
    finally { setBusy(false) }
  }

  function update(next: PeerDeviceView) {
    setView(next)
    changed(next)
  }
  const form = view && { ...view.config, ...draft }
  const runtime = view && form && (form.runtime ? view.runtimes.find(item => item.id === form.runtime) : view.runtimes[0])
  const currentShare = (view?.config.shareRoots ?? view?.defaultShareRoots ?? []).join('\n')
  const shareText = shareDraft ?? currentShare
  const shareChanged = shareText !== currentShare
  const canShare = view?.canShare || !!shareText.trim()
  const legacyShare = !!view?.tokenRotationBlocked && view.config.shareRoots === undefined && view.defaultShareRoots === undefined
  const dirty = view && (shareChanged || Object.entries(draft).some(([key, value]) => view.config[key as keyof PeerDeviceConfig] !== value))
  const field = <K extends keyof PeerDeviceConfig>(key: K, value: PeerDeviceConfig[K]) =>
    setDraft(previous => ({ ...previous, [key]: value }))

  return <section className="peer-device-settings" aria-label="本机设置">
    <header className="peer-directory-toolbar">
      <h3>本机</h3>
      {view && <>
        <span className="peer-device-status" aria-live="polite">{stateLabels[view.status]}</span>
        <small>{view.platform} · {view.nodeId}</small>
        <label className="peer-reception-toggle"><input type="checkbox" role="switch" checked={view.config.acceptTasks}
          disabled={busy || !view.runtimes.length && !view.config.acceptTasks}
          aria-describedby={!view.runtimes.length ? receptionHint : undefined}
          onChange={event => {
            const acceptTasks = event.currentTarget.checked
            void run(async () => update(await client.saveDevice(view.revision, { acceptTasks })))
          }} />接待其他设备</label>
      </>}
    </header>
    {error && <p role="alert">{error} <button type="button" disabled={busy} onClick={() => {
      setError('')
      setAttempt(value => value + 1)
    }}>刷新</button></p>}
    {notice && <p role="status">{notice}</p>}
    {!view && !error && <p role="status">正在读取本机设置</p>}
    {view && form && <>
      <div className="peer-directory-toolbar peer-device-credential">
        <span>令牌</span><code aria-label="本机节点令牌">{secret || '•'.repeat(24)}</code>
        <button type="button" disabled={busy} onClick={() => {
          if (secret) setSecret('')
          else void run(async () => setSecret((await client.deviceToken()).token))
        }}>{secret ? '隐藏' : '显示'}</button>
        <button type="button" disabled={busy || view.tokenRotationBlocked} onClick={() => {
          if (!window.confirm('重新生成后，使用原灵网节点令牌的设备需要重新配对。继续？')) return
          void run(async () => {
            update(await client.rotateToken(view.revision))
            setSecret('')
            setNotice('已生成新令牌')
          })
        }}>重新生成</button>
        {view.tokenRotationBlocked && <small>旧节点协议还有接口在用，两个服务共用此令牌。</small>}
      </div>
      <form onSubmit={event => {
        event.preventDefault()
        if (!dirty) return
        const changes = Object.fromEntries(Object.entries(draft).filter(([key, value]) => view.config[key as keyof PeerDeviceConfig] !== value))
        if (shareChanged) changes.shareRoots = shareText.split(/\r?\n/).map(path => path.trim()).filter(Boolean)
        void run(async () => {
          update(await client.saveDevice(view.revision, changes))
          setDraft({})
          setShareDraft(undefined)
          setNotice('已保存设备设置')
        })
      }}>
        <fieldset disabled={busy}>
          <label>节点名称<input required maxLength={120} value={form.name} onChange={event => field('name', event.target.value)} /></label>
          <label>对外地址<input maxLength={1024} value={form.endpoint} aria-describedby={view.config.endpoint ? endpointHint : undefined}
            onChange={event => field('endpoint', event.target.value)} /></label>
          {view.config.endpoint && <small className="peer-endpoint-hint" id={endpointHint}>对方填 <code>{view.config.endpoint}</code></small>}
          <div className="peer-device-toggles">
            <label><input type="checkbox" role="switch" checked={form.shareFiles && (canShare || legacyShare)}
              disabled={!canShare && !(legacyShare && form.shareFiles)}
              onChange={event => field('shareFiles', event.target.checked)} />文件共享</label>
            <label><input type="checkbox" role="switch" checked={form.notify}
              onChange={event => field('notify', event.target.checked)} />系统通知</label>
          </div>
          <label>共享目录<textarea rows={2} value={shareText} aria-describedby="peer-share-help"
            onChange={event => setShareDraft(event.target.value)} /></label>
          <small id="peer-share-help">每行填一个本机绝对目录。保存后，其他设备只能从这些目录取回文件。</small>
          {form.notify && !view.canNotify && <small>当前宿主不提供系统通知</small>}
          {view.runtimes.length > 0 && <div className="peer-device-runtime">
            <label>接待运行器<select value={form.runtime} onChange={event => setDraft(current => ({
              ...current, runtime: event.target.value as PeerDeviceConfig['runtime'], model: '',
            }))}>
              <option value="">默认运行器</option>
              {view.runtimes.map(item => <option key={item.id} value={item.id}>{harnessLabel[item.id]}</option>)}
              {form.runtime && !runtime && <option value={form.runtime} disabled>{harnessLabel[form.runtime]}（不可用）</option>}
            </select></label>
            <label>接待模型<select value={form.model} onChange={event => field('model', event.target.value)}>
              <option value="">{runtime?.defaultModel || '运行器默认模型'}</option>
              {runtime?.models.map(model => <option key={model} value={model}>{model}</option>)}
              {form.model && !runtime?.models.includes(form.model) && <option value={form.model} disabled>{form.model}（不可用）</option>}
            </select></label>
            <label>接待权限<select aria-label="接待权限" value={form.permission}
              onChange={event => field('permission', event.target.value as PeerDeviceConfig['permission'])}>
              {runtime?.permissions.map(mode => <option key={mode} value={mode}>{runtime.id === 'codex' && mode === 'default'
                ? '只读（默认）' : peerPermissions[mode]}</option>)}
              {!runtime?.permissions.includes(form.permission) &&
                <option value={form.permission} disabled>{peerPermissions[form.permission]}（未开放）</option>}
            </select></label>
          </div>}
          {!view.runtimes.length && <small id={receptionHint}>本机尚未配置接待运行器</small>}
          {view.permissionBlocked && <p role="status">当前接待权限未开放</p>}
          <details>
            <summary>更多设置</summary>
            <div className="peer-device-runtime">
              <label>角色<select aria-label="角色" value={form.role} onChange={event => field('role', event.target.value as PeerDeviceConfig['role'])}>
                {Object.entries(peerRoles).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
              </select></label>
              <label>无输出超时（秒）<input type="number" min={60} max={7200} value={form.idleSeconds ?? ''}
                placeholder="使用服务默认值" onChange={event => field('idleSeconds', event.target.value === '' ? null : event.target.valueAsNumber)} /></label>
            </div>
            <label>接待工作目录<input maxLength={4096} value={form.workdir} placeholder={view.defaultWorkdir || '使用服务默认目录'}
              onChange={event => field('workdir', event.target.value)} /></label>
            <label>收件目录<input maxLength={4096} value={form.inboxDir} placeholder="推送和取回的文件保存到此目录"
              onChange={event => field('inboxDir', event.target.value)} /></label>
            <label>设备职责<input maxLength={8192} value={form.deviceRole} onChange={event => field('deviceRole', event.target.value)} /></label>
            <label>本机上下文<textarea maxLength={8192} rows={2} value={form.localContext} onChange={event => field('localContext', event.target.value)} /></label>
            <label>负责事项<textarea maxLength={8192} rows={2} value={form.responsibilities} onChange={event => field('responsibilities', event.target.value)} /></label>
            <label>角色补充<textarea maxLength={8192} rows={2} value={form.roleNotes} onChange={event => field('roleNotes', event.target.value)} /></label>
          </details>
          {dirty && <button type="submit">保存设备设置</button>}
        </fieldset>
      </form>
      <div className="peer-directory-toolbar">
        <small>启动于 {date.format(view.startedAt)}</small>
        {view.service && <button type="button" disabled={busy || restartingPid !== undefined} onClick={() => void run(async () => {
          const next = await client.restartDevice(view.service!.pid)
          setView(next)
          if (!next.service?.restartRequestedAt) setNotice('灵网服务已重新连接')
        })}>重启服务</button>}
        {restartingPid !== undefined && <small role="status">{view.service!.activeWork > 0
          ? '正在交接在途轮次，服务恢复后自动续接' : '正在重启，等待服务恢复'}</small>}
      </div>
    </>}
  </section>
}
