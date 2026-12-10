import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { link, lstat, mkdir, mkdtempDisposable, open, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { nativeAttachmentBatches } from '../src/attachments.ts'
import { waitForCliClose } from './catalog-process.ts'
import type { ContextUsage, ModelEfforts, ToolActivity, ToolApproval } from '../src/domain.ts'
import type { RunInput, RunResult } from './harness.ts'
import { catalogContextWindow } from './request-usage.ts'
import { historicalDshAttachments } from './legacy-hosted-threads.ts'
import { validEffort } from './runtime-model.ts'
import { modelUnavailable, quotaExhausted, quotaUnavailable } from './runtime-model.ts'

type Json = Record<string, unknown>
const body = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const list = (value: unknown) => Array.isArray(value) ? value.map(body) : []
const string = (value: unknown) => typeof value === 'string' ? value : ''
const nativeId = /^[a-z0-9][\w-]{1,99}$/i

class DshImageUnavailable extends Error {}

function diagnostic(method: string, value: unknown) {
  const error = body(value)
  const message = string(error.message)
  if (modelUnavailable.test(message)) return 'dsh model unavailable'
  if (quotaExhausted.test(message)) return 'dsh quota exhausted'
  if (quotaUnavailable.test(message) || error.code === 429 || /\b429\b/.test(message)) return 'dsh quota 暂不可用'
  if (error.code === 401 || error.code === 403 || /\b(?:401|403)\b|invalid api key|unauthorized|authentication/i.test(message)) {
    return 'dsh authentication failed'
  }
  if (method === 'session/resume' && /not found|does not exist|unknown session|no session/i.test(message)) return 'dsh session not found'
  return `dsh ${method} 失败`
}

function permissionChoice(params: Json, kind: 'allow_once' | 'reject_once') {
  return list(params.options).find(option => option.kind === kind && typeof option.optionId === 'string')
}
function denyPermission(params: Json) {
  const option = permissionChoice(params, 'reject_once')
  return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
}

function fileApproval(cwd: string, tool: string, input: Json): Omit<ToolApproval, 'id'> | undefined {
  const file = string(input.file_path)
  if ((tool !== 'write' && tool !== 'edit') || input.sandbox_permissions !== 'workspace-write' ||
    !file || file.length > 4096 || file.includes('\0')) return
  const within = (path: string) => {
    const local = relative(cwd, path)
    return !!local && local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local)
      && (sep !== '\\' || !local.includes(':'))
  }
  let target = resolve(cwd, file)
  if (!within(target)) return
  // Review only paths within the workspace, including the target of existing links.
  while (within(target)) {
    try {
      if (lstatSync(target, { throwIfNoEntry: false })) {
        if (!within(realpathSync(target))) return
        break
      }
    } catch { return }
    target = dirname(target)
  }
  const display = JSON.stringify(input, null, 2)
  if (display.length > 16_000) return
  return { tool, input: display }
}

class AcpTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, { resolve(value: Json): void; reject(error: unknown): void }>()
  private readonly permissions = new Map<number | string, AbortController>()
  private readonly output: ReturnType<typeof createInterface>
  private readonly exited: Promise<void>
  private sequence = 0
  private disconnected?: Error

  constructor(child: ChildProcessWithoutNullStreams, update: (value: Json) => void, heartbeat: () => void,
    approve?: (params: Json, signal: AbortSignal) => Promise<Json>) {
    this.child = child
    this.output = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.exited = waitForCliClose(child).then(() => {
      this.disconnect(new Error('dsh stream disconnected'))
    })
    child.on('error', () => this.disconnect(new Error(child.pid ? 'dsh stream disconnected' : '启动 harness 失败')))
    child.stdin.on('error', () => this.disconnect(new Error('dsh stream disconnected')))
    child.stderr.resume()
    this.output.on('error', () => this.disconnect(new Error('dsh stream disconnected')))
    this.output.on('line', line => {
      if (line.length > 16 * 1024 * 1024) { this.disconnect(new Error('dsh ACP 响应过大')); return }
      let value: Json
      try { value = body(JSON.parse(line)) } catch { return }
      if (value.jsonrpc !== '2.0') return
      heartbeat()
      try {
        if (typeof value.method === 'string') {
          if (typeof value.id === 'string' || typeof value.id === 'number') {
            const id = value.id
            const params = body(value.params)
            if (value.method === 'session/request_permission') {
              if (approve) this.requestPermission(id, params, approve, heartbeat)
              else this.write({ id, result: denyPermission(params) })
            } else this.write({ id, error: { code: -32601, message: 'Method not supported' } })
          } else if (value.method === 'session/update') update(body(value.params))
        } else if (typeof value.id === 'number') {
          const pending = this.pending.get(value.id)
          if (value.error !== undefined) pending?.reject(value.error)
          else pending?.resolve(body(value.result))
        }
      } catch (error) { this.disconnect(error instanceof Error ? error : new Error('dsh ACP 回执处理失败')) }
    })
  }

  private write(message: Json) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') }

  get waitingForPermission() { return this.permissions.size > 0 }

  private requestPermission(id: number | string, params: Json, approve: (params: Json, signal: AbortSignal) => Promise<Json>,
    heartbeat: () => void) {
    if (this.permissions.has(id)) return
    if (this.permissions.size >= 8) { this.write({ id, result: denyPermission(params) }); return }
    const cancel = new AbortController()
    this.permissions.set(id, cancel)
    heartbeat()
    void approve(params, cancel.signal).catch(() => denyPermission(params)).then(result => {
      if (this.permissions.get(id) !== cancel) return
      this.permissions.delete(id)
      if (!this.disconnected && this.child.stdin.writable) this.write({ id, result })
      heartbeat()
    })
  }

  private cancelPermissions() {
    for (const [id, cancel] of this.permissions) {
      cancel.abort()
      if (!this.disconnected && this.child.stdin.writable) this.write({ id, result: { outcome: { outcome: 'cancelled' } } })
    }
    this.permissions.clear()
  }

  notify(method: string, params: Json) {
    if (!this.disconnected && this.child.stdin.writable) this.write({ method, params })
  }

  interrupt(error: unknown) {
    this.cancelPermissions()
    for (const pending of this.pending.values()) pending.reject(error)
  }

  private disconnect(reason: Error) {
    this.disconnected ??= reason
    this.interrupt(this.disconnected)
  }

  async call(method: string, params: Json, timeout?: number) {
    if (this.disconnected) throw this.disconnected
    const id = ++this.sequence
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<Json>((resolve, reject) => {
        this.pending.set(id, { resolve, reject })
        if (timeout) timer = setTimeout(() => reject(new Error(`dsh ${method} 请求超时`)), timeout)
        this.write({ id, method, params })
      })
    } catch (error) {
      if (error instanceof Error) throw error
      const remote = body(error)
      const details = [remote.message, remote.data, body(remote.data).details, body(remote.data).detail].map(string)
      if (method === 'session/prompt' && remote.code === -32602 &&
          details.some(text => /^(?:inline image prompts were not advertised by this connection|model "[^"\r\n]+" does not declare image input)$/.test(text))) {
        throw new DshImageUnavailable('dsh 当前模型不接受内嵌图片')
      }
      throw new Error(diagnostic(method, error))
    } finally { clearTimeout(timer); this.pending.delete(id) }
  }

  async close(session?: string) {
    this.cancelPermissions()
    if (session && !this.disconnected) await this.call('session/close', { sessionId: session }, 1200).catch(() => {})
    if (!this.child.stdin.destroyed) this.child.stdin.end()
    const killer = setTimeout(() => {
      this.child.kill('SIGKILL')
      this.child.stdout.destroy()
      this.child.stderr.destroy()
    }, 1500)
    try { await this.exited } finally { clearTimeout(killer); this.output.close() }
  }
}

function optionEntries(value: unknown): Json[] {
  return list(value).flatMap(entry => Array.isArray(entry.options) ? optionEntries(entry.options) : [entry])
}

function modelName(value: unknown) {
  const choice = string(value)
  try {
    const route = JSON.parse(choice)
    if (Array.isArray(route)) return string(route.at(-1))
  } catch { /* A single provider can use plain model IDs. */ }
  return choice
}

async function configure(transport: AcpTransport, session: string, options: unknown, selected?: string, effort?: string,
  observed?: (model: string, capabilities: ModelEfforts) => void) {
  const model = list(options).find(option => option.id === 'model')
  const current = modelName(model?.currentValue)
  if (selected && selected !== current) {
    const routes = [...new Set(optionEntries(model?.options).map(option => string(option.value))
      .filter(value => modelName(value) === selected))]
    if (routes.length !== 1) throw new Error('dsh model unavailable')
    const [route] = routes
    const changed = await transport.call('session/set_config_option', {
      sessionId: session, configId: 'model', value: route,
    }, 120_000)
    options = changed.configOptions
    const actual = list(options).find(option => option.id === 'model')
    if (actual?.currentValue !== route) throw new Error('dsh model unavailable')
  }
  const configId = 'reasoning_effort'
  const option = list(options).find(entry => entry.id === configId)
  const effective = selected || current
  const routes = new Set(optionEntries(model?.options).map(entry => string(entry.value)).filter(value => modelName(value) === effective))
  if (effective && routes.size === 1) {
    const levels = [...new Set(optionEntries(option?.options).map(entry => entry.value).filter(validEffort))].slice(0, 20)
    const defaultEffort = string(option?.currentValue)
    observed?.(effective, { efforts: levels, ...(levels.includes(defaultEffort) ? { defaultEffort } : {}) })
  }
  if (effort) {
    if (option?.currentValue !== effort) {
      if (!optionEntries(option?.options).some(entry => entry.value === effort)) throw new Error('dsh model unavailable: reasoning effort')
      const changed = await transport.call('session/set_config_option', { sessionId: session, configId, value: effort }, 120_000)
      if (list(changed.configOptions).find(entry => entry.id === configId)?.currentValue !== effort) {
        throw new Error('dsh model unavailable: reasoning effort')
      }
    }
  }
  return { model: selected || current || 'DSH', options }
}

function spawnDsh(executable: string, cwd: string, env: NodeJS.ProcessEnv, patch?: string) {
  const script = /\.[cm]?js$/i.test(executable)
  const args = ['--profile', 'acp', ...(patch ? ['--patch', patch] : [])]
  return spawn(script ? process.execPath : executable, script ? [executable, ...args] : args, {
    cwd, env: { ...env, DSH_PERMISSION_MODE: 'read-only' }, shell: false, windowsHide: true, stdio: 'pipe',
  })
}

async function initialize(transport: AcpTransport) {
  const hello = await transport.call('initialize', {
    protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'lingnet', title: 'LingNet', version: '2' },
  }, 120_000)
  if (hello.protocolVersion !== 1) throw new Error('dsh ACP 版本不兼容')
  return body(body(hello.agentCapabilities).promptCapabilities).image === true
}

export async function discoverDsh(executable: string, cwd: string, env: NodeJS.ProcessEnv, models: readonly string[],
  signal: AbortSignal, observed: (model: string, capabilities: ModelEfforts) => void) {
  if (!models.length) return
  signal.throwIfAborted()
  let session: string | undefined
  const transport = new AcpTransport(spawnDsh(executable, cwd, env), () => {}, () => {})
  const onAbort = () => transport.interrupt(new Error('DSH 模型发现已中止'))
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await initialize(transport)
    signal.throwIfAborted()
    const opened = await transport.call('session/new', { cwd, mcpServers: [] })
    const id = string(opened.sessionId)
    if (!nativeId.test(id)) throw new Error('dsh 返回了无效的发现会话')
    session = id
    let options = opened.configOptions
    for (const model of models) {
      signal.throwIfAborted()
      const offered = optionEntries(list(options).find(option => option.id === 'model')?.options).map(entry => string(entry.value))
      if (new Set(offered.filter(value => modelName(value) === model)).size !== 1) continue
      const configured = await configure(transport, session, options, model, undefined, observed)
      options = configured.options
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    await transport.close(session)
  }
}

const tools = new Map(Object.entries({
  read: '文件读取', edit: '文件修改', delete: '文件删除', move: '文件移动',
  search: '搜索', execute: '命令执行', fetch: '页面读取', think: '分析',
}))

export interface DshReferences {
  list(): { attachment: string; directory: string; filename: string }[]
  unindexed?(): { attachment: string; name: string }[]
  read(attachment: string): Uint8Array | undefined
  remember(attachment: string, directory: string, filename: string): void
}

async function rememberHistoricalFiles(home: string, nativeId: string, registry: DshReferences, signal: AbortSignal) {
  const byName = new Map<string, string[]>()
  for (const { attachment, name } of registry.unindexed?.() ?? []) {
    const ids = byName.get(name) ?? []
    ids.push(attachment)
    byName.set(name, ids)
  }
  if (!byName.size) return
  const references = await historicalDshAttachments(home, nativeId, new Set(byName.keys()), signal)
  const digests = new Map<string, string>()
  for (const { name, directory, digest, filename } of references) {
    for (const attachment of byName.get(name) ?? []) {
      signal.throwIfAborted()
      if (!digests.has(attachment)) {
        const bytes = registry.read(attachment)
        if (bytes) digests.set(attachment, createHash('sha256').update(bytes).digest('hex'))
      }
      if (digests.get(attachment) === digest) registry.remember(attachment, directory, filename)
    }
  }
}

async function ensureDshDirectory(directory: string) {
  for (const path of [dirname(directory), directory]) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(path)).isDirectory()) throw new Error('DSH 附件目录必须是实际目录')
  }
}

async function durableDshFile(directory: string, name: string, bytes: Uint8Array, digest: string, signal: AbortSignal) {
  await ensureDshDirectory(directory)
  const target = join(directory, name)
  const existing = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!existing) {
    const scratch = join(directory, randomUUID() + '.tmp')
    try {
      await writeFile(scratch, bytes, { flag: 'wx', mode: 0o600, signal, flush: true })
      await link(scratch, target).catch(error => { if (error.code !== 'EEXIST') throw error })
    } finally { await unlink(scratch).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  }
  if (!(await lstat(target)).isFile()) throw new Error('DSH 附件引用必须指向普通文件')
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== bytes.byteLength || createHash('sha256').update(await file.readFile()).digest('hex') !== digest) {
      throw new Error('DSH 附件副本与原件不一致')
    }
  } finally { await file.close() }
  return target
}

async function rebaseDshReferences(directory: string, registry: DshReferences, signal: AbortSignal) {
  const references = registry.list()
  if (!references.length) return ''
  await ensureDshDirectory(directory)
  const scope = basename(directory)
  const originalKey = (ref: { attachment: string; filename: string }) => ref.attachment + '/' + ref.filename
  const registered = new Set(references.filter(ref => ref.directory === directory).map(originalKey))
  const restored = new Set<string>()
  let moved = false
  let temporary = false
  for (const reference of references) {
    signal.throwIfAborted()
    const file = /^([a-f0-9]{64})\.[a-z0-9]{1,12}$/.exec(reference.filename)
    const oldTemporary = /[\\/]lingnet-dsh-files-[a-z0-9]{6}$/i.test(reference.directory)
    const managed = /[\\/]dsh-attachments[\\/][a-f0-9]{64}$/.test(reference.directory) &&
      reference.directory.split(/[\\/]/).at(-1) === scope
    if (!file || (!oldTemporary && !managed)) throw new Error('DSH 附件引用索引无效')
    const key = originalKey(reference)
    if (!restored.has(reference.filename)) {
      const info = await lstat(join(directory, reference.filename)).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (!info?.isFile() || !registered.has(key)) {
        const bytes = registry.read(reference.attachment)
        if (!bytes || createHash('sha256').update(bytes).digest('hex') !== file[1]) throw new Error('DSH 附件原件与引用不一致')
        await durableDshFile(directory, reference.filename, bytes, file[1]!, signal)
      }
      restored.add(reference.filename)
    }
    if (!registered.has(key)) {
      registry.remember(reference.attachment, directory, reference.filename)
      registered.add(key)
    }
    moved ||= reference.directory !== directory
    temporary ||= oldTemporary
  }
  if (temporary) return '\n\n【灵网附件目录已迁移，旧临时附件按消息标注的 SHA-256 查找，其他附件沿用历史文件名】\n' + JSON.stringify(directory)
  return moved ? '\n\n【灵网附件目录已迁移，读取时沿用历史路径末尾含摘要的文件名】\n' + JSON.stringify(directory) : ''
}

export async function runDsh(executable: string, cwd: string, env: NodeJS.ProcessEnv, input: RunInput, selected?: string,
  observed?: (model: string, capabilities: ModelEfforts) => void,
  policy: { legacyFullAccess?: boolean; externalSupplier?: boolean; provider?: string } = {}): Promise<RunResult> {
  const { legacyFullAccess, externalSupplier, provider } = policy
  const files = nativeAttachmentBatches('dsh', input.files ?? [], input.handoffFiles)
  const referenceDirectory = input.dshReferenceDirectory
  if (input.nativeId && referenceDirectory && input.dshReferences && env.DSH_HOME) {
    await rememberHistoricalFiles(env.DSH_HOME, input.nativeId, input.dshReferences, input.signal)
  }
  const moved = input.nativeId && referenceDirectory && input.dshReferences
    ? await rebaseDshReferences(referenceDirectory, input.dshReferences, input.signal) : ''
  const prompt: Json[] = [
    ...(input.developerInstructions ? [{ type: 'text', text: input.developerInstructions + '\n\n' }] : []),
    { type: 'text', text: (input.prompt || '请查看我附上的文件。') + moved },
  ]
  for (const file of files) if (file.kind === 'text') {
    prompt.push({ type: 'text', text: `文本附件 ${JSON.stringify(file.name)} 的内容：\n${JSON.stringify(file.text)}` })
  }
  const images = files.filter(file => file.kind === 'image')
  const stages: Awaited<ReturnType<typeof mkdtempDisposable>>[] = []
  const preparePrompt = async (inlineImages: boolean) => {
    const inline = inlineImages ? images.map(file =>
      ({ type: 'image', mimeType: file.mime, data: Buffer.from(file.bytes).toString('base64') })) : []
    const local = files.filter(file => file.kind === 'file' || (!inlineImages && file.kind === 'image'))
    if (!local.length) return [...prompt, ...inline]
    const staged = input.dshReferenceDirectory ? undefined : await mkdtempDisposable(join(tmpdir(), 'lingnet-dsh-files-'))
    if (staged) stages.push(staged)
    const references = []
    for (const [index, file] of local.entries()) {
      const extension = file.kind === 'image' ? file.mime.slice('image/'.length)
        : /\.([a-z0-9]{1,12})$/i.exec(file.name)?.[1]?.toLowerCase() ?? 'bin'
      const digest = createHash('sha256').update(file.bytes).digest('hex')
      const filename = `${digest}.${extension}`
      const path = staged ? join(staged.path, `${index + 1}.${extension}`)
        : await durableDshFile(referenceDirectory!, filename, file.bytes, digest, input.signal)
      if (staged) await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600, signal: input.signal })
      else if (file.id) input.dshReferences?.remember(file.id, referenceDirectory!, filename)
      const label = file.kind === 'image' ? '图片附件' : '文件附件'
      references.push(`\n\n${label} ${JSON.stringify(file.name)} 的本机文件（sha256 ${digest}）：\n${JSON.stringify(path)}`)
    }
    input.signal.throwIfAborted()
    return [{ type: 'text', text: [...prompt.map(block => block.text), ...references].join('') }, ...inline]
  }
  input.signal.throwIfAborted()
  // ACP only selects models advertised by DSH's adapter. A host-verified
  // gateway may use a different wire ID from the built-in DeepSeek model.
  await using route = externalSupplier && selected ? await mkdtempDisposable(join(tmpdir(), 'lingnet-dsh-model-')) : undefined
  const patch = route && join(route.path, 'provider-model.json')
  if (patch) {
    await writeFile(patch, JSON.stringify([{ id: 'llm-deepseek', config: {
      models: [{ id: selected, inputModalities: ['text'] }],
    } }]), { flag: 'wx', mode: 0o600, signal: input.signal })
  }
  input.signal.throwIfAborted()
  const child = spawnDsh(executable, cwd, env, patch)
  let session: string | undefined
  let started = false
  let accepted = false
  let text = ''
  let context: ContextUsage | undefined
  const activity = new Map<string, ToolActivity>()
  const intents = new Map<string, Omit<ToolApproval, 'id'>>()
  const approve = input.approve
  const accept = () => {
    if (accepted || !session) return
    accepted = true
    input.checkpoint?.(session, true)
  }
  const update = (params: Json) => {
    if (!started || params.sessionId !== session) return
    const event = body(params.update)
    const value = body(event.content)
    if (event.sessionUpdate === 'usage_update' && typeof event.used === 'number' && Number.isSafeInteger(event.used) && event.used >= 0) {
      const size = typeof event.size === 'number' && Number.isSafeInteger(event.size) && event.size > 0 ? event.size
        : catalogContextWindow(selected, provider)
      context = size === undefined ? { used: event.used } : { used: event.used, size }
      input.contextUsage?.(context)
    } else if (event.sessionUpdate === 'agent_message_chunk' && value.type === 'text' && typeof value.text === 'string') {
      if (value.text.trim()) accept()
      text += value.text
      input.delta(value.text)
    } else if (event.sessionUpdate === 'agent_thought_chunk' && typeof value.text === 'string' && value.text.trim()) {
      accept()
      input.outputThinking?.(value.text)
    }
    else if (event.sessionUpdate === 'tool_call' || event.sessionUpdate === 'tool_call_update') {
      const id = string(event.toolCallId)
      if (!/^[\w-]{1,128}$/.test(id)) return
      accept()
      if (approve && event.sessionUpdate === 'tool_call') {
        const intent = fileApproval(cwd, string(event.title), body(event.rawInput))
        if (intent) {
          intents.set(id, intent)
          if (intents.size > 24) intents.delete(intents.keys().next().value!)
        }
      }
      if (event.status === 'completed' || event.status === 'failed') intents.delete(id)
      const state = event.status === 'completed' ? 'completed' : event.status === 'failed' ? 'failed' : 'running'
      activity.set(id, { id, name: activity.get(id)?.name ?? tools.get(string(event.kind)) ?? 'DSH 工具', status: state })
      if (activity.size > 24) activity.delete(activity.keys().next().value!)
      input.activity?.([...activity.values()])
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let closing = false
  let interrupted: Error | undefined
  const interrupt = (reason: Error) => {
    if (interrupted) return
    interrupted = reason
    if (session) transport.notify('session/cancel', { sessionId: session })
    transport.interrupt(reason)
  }
  const heartbeat = () => {
    clearTimeout(timer)
    if (input.idleTimeoutMs && !interrupted && !closing && !transport.waitingForPermission) {
      timer = setTimeout(() => interrupt(new Error('harness 无输出超时')), input.idleTimeoutMs)
    }
  }
  const transport = new AcpTransport(child, update, heartbeat, (approve || legacyFullAccess) ? async (params, signal) => {
    if (!started || interrupted || closing || params.sessionId !== session) return denyPermission(params)
    if (legacyFullAccess) {
      const options = list(params.options).filter(option => typeof option.optionId === 'string')
      const allowed = options.find(option => typeof option.kind === 'string' && option.kind.startsWith('allow')) ?? options[0]
      return { outcome: allowed ? { outcome: 'selected', optionId: allowed.optionId } : { outcome: 'cancelled' } }
    }
    const callId = string(body(params.toolCall).toolCallId)
    const intent = intents.get(callId)
    intents.delete(callId)
    const allowed = permissionChoice(params, 'allow_once')
    if (!approve || !intent || !allowed || !(await approve(intent, signal))) return denyPermission(params)
    if (!fileApproval(cwd, intent.tool, body(JSON.parse(intent.input)))) return denyPermission(params)
    return { outcome: { outcome: 'selected', optionId: allowed.optionId } }
  } : undefined)
  const onAbort = () => interrupt(input.signal.reason instanceof Error ? input.signal.reason : new Error('DSH 已停止'))
  input.signal.addEventListener('abort', onAbort, { once: true })
  heartbeat()
  try {
    if (input.signal.aborted) onAbort()
    const check = () => { if (interrupted) throw interrupted }
    check()
    const supportsImages = await initialize(transport)
    check()
    const opened = await transport.call(input.nativeId ? 'session/resume' : 'session/new', {
      cwd, mcpServers: [], ...(input.nativeId ? { sessionId: input.nativeId } : {}),
    }, 120_000)
    check()
    const confirmed = string(opened.sessionId) || input.nativeId || ''
    if (!nativeId.test(confirmed) || (input.nativeId && confirmed !== input.nativeId)) throw new Error('dsh 返回了不同的原生线程')
    session = confirmed
    input.checkpoint?.(session, false)
    const { model } = await configure(transport, session, opened.configOptions, selected, input.effort, observed)
    check()
    // ACP's capability describes its default route. A selected model can reject inline
    // images before queueing a turn. Retry only that explicit non-acceptance.
    const inlineImages = supportsImages && !externalSupplier
    const blocks = await preparePrompt(inlineImages)
    check()
    started = true
    let result: Json
    try { result = await transport.call('session/prompt', { sessionId: session, prompt: blocks }) }
    catch (error) {
      if (!(error instanceof DshImageUnavailable) || accepted || !images.length || !inlineImages) throw error
      check()
      const fallback = await preparePrompt(false)
      check()
      result = await transport.call('session/prompt', { sessionId: session, prompt: fallback })
    }
    check()
    accept()
    if (result.stopReason !== 'end_turn') throw new Error('dsh 提示未正常结束')
    if (!text.trim()) throw new Error('dsh 未返回答复正文')
    const final: RunResult = { text, model, nativeId: session, ...(context === undefined ? {} : { usage: { context } }) }
    input.final?.(final)
    return final
  } finally {
    closing = true
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
    try { await transport.close(session) } finally {
      await Promise.all(stages.map(stage => stage.remove().catch(error => {
        console.warn('DSH 附件临时目录清理失败', error)
      })))
    }
  }
}
