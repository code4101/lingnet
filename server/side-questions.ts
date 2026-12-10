import { randomUUID } from 'node:crypto'
import { catalogObject as object, withJsonLineProcess } from './catalog-process.ts'
import { ServiceError } from './service-error.ts'
import { imageMime, nativeAttachmentSizes, type AttachmentBytes } from '../src/attachments.ts'

export interface SidePrompt { question: string; images: AttachmentBytes[] }
export interface SideAnswer { answer: string; durationMs: number; sideId?: string }
type WaitPrompt = () => Promise<SidePrompt | undefined>
type SideTask = (next: WaitPrompt, report: (answer: SideAnswer) => void, signal: AbortSignal) => Promise<void>
type Pending = { prompt: SidePrompt; delivered: boolean; resolve(answer: SideAnswer): void; reject(error: Error): void }
type Branch = {
  session: string; owner: string; control: AbortController; pending?: Pending; wake?: () => void
  idle?: ReturnType<typeof setTimeout>
}

export function sidePrompt(value: unknown): SidePrompt {
  const raw = object(value)
  const { question, images } = raw
  if (typeof question !== 'string' || question.length > 32_000 || !Array.isArray(images) || images.length > 10 ||
      (!question.trim() && !images.length)) throw new ServiceError(422, '请输入旁问或粘贴图片')
  const files = images.map((image, index) => {
    if (typeof image !== 'string' || image.length > 7_000_000 ||
        image.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(image)) {
      throw new ServiceError(422, '旁问图片格式无效')
    }
    const bytes = Buffer.from(image, 'base64')
    const mime = imageMime(bytes)
    if (!mime) throw new ServiceError(422, '旁问仅支持 PNG、JPEG、WebP 和 GIF 图片')
    return { name: `image-${index + 1}.${mime.slice(6)}`, bytes }
  })
  try { nativeAttachmentSizes(files.map(file => ({ size: file.bytes.length }))) }
  catch (error) { throw new ServiceError(422, error instanceof Error ? error.message : '旁问图片过大') }
  return { question: question.trim(), images: files }
}

const idleMs = 30 * 60_000
const timeoutMs = 300_000
const limit = 8
const expired = () => new ServiceError(409, '旁问已失效，请重新开始')
const failed = () => new ServiceError(502, '运行器未完成旁问，请重新开始')

/** Ephemeral Codex threads belong to one process, session, and viewer. */
export class CodexSideBranches {
  private branches = new Map<string, Branch>()
  get busy() { return [...this.branches.values()].filter(branch => branch.pending).length }

  async ask(session: string, owner: string, id: string | undefined, prompt: SidePrompt, start: SideTask, request: AbortSignal) {
    request.throwIfAborted()
    const saved = id ? this.branches.get(id) : undefined
    if (id && (!saved || saved.session !== session || saved.owner !== owner)) throw expired()
    if (saved?.pending) throw new ServiceError(409, '上一条旁问还在回答')
    if (!saved && this.branches.size >= limit) throw new ServiceError(429, '旁问分支数量已达上限')
    const sideId = id ?? randomUUID()
    const branch = saved ?? { session, owner, control: new AbortController() }
    if (!saved) this.branches.set(sideId, branch)
    clearTimeout(branch.idle)
    const answer = new Promise<SideAnswer>((resolve, reject) => {
      branch.pending = { prompt, delivered: false, resolve, reject }
    })
    branch.wake?.()
    if (!saved) {
      const next: WaitPrompt = async () => {
        if (!branch.pending && !branch.control.signal.aborted) {
          await new Promise<void>(resolve => { branch.wake = resolve })
        }
        branch.wake = undefined
        if (branch.control.signal.aborted) return
        if (branch.pending && !branch.pending.delivered) {
          branch.pending.delivered = true
          return branch.pending.prompt
        }
      }
      const stopped = (error?: unknown) => this.remove(sideId, error instanceof ServiceError ? error : failed())
      void Promise.resolve().then(() => start(next, result => {
        if (!branch.pending?.delivered || branch.control.signal.aborted) return
        const pending = branch.pending
        branch.pending = undefined
        branch.idle = setTimeout(() => this.remove(sideId, expired()), idleMs).unref()
        pending.resolve({ ...result, sideId })
      }, branch.control.signal)).then(stopped, stopped)
    }
    const cancel = () => this.remove(sideId, expired())
    const timer = setTimeout(() => this.remove(sideId, new ServiceError(504, '旁问超时，请重新开始')), timeoutMs).unref()
    request.addEventListener('abort', cancel, { once: true })
    if (request.aborted) cancel()
    try { return await answer }
    finally { clearTimeout(timer); request.removeEventListener('abort', cancel) }
  }

  close(session: string, owner: string, id: string) {
    const branch = this.branches.get(id)
    if (branch?.session === session && branch.owner === owner) this.remove(id, expired())
  }
  closeAll() {
    for (const id of this.branches.keys()) this.remove(id, expired())
  }
  private remove(id: string, error: Error) {
    const branch = this.branches.get(id)
    if (!branch) return
    this.branches.delete(id)
    clearTimeout(branch.idle)
    branch.pending?.reject(error)
    branch.control.abort(error)
    branch.wake?.()
  }
}

type Json = Record<string, unknown>
function str(value: unknown) { return typeof value === 'string' ? value : '' }

export async function runCodexSide(options: {
  executable: string; cwd: string; env: NodeJS.ProcessEnv; args: string[]; nativeId: string; model?: string; effort?: string
}, next: WaitPrompt, report: (answer: SideAnswer) => void, signal: AbortSignal) {
  const { executable, cwd, env, args, nativeId, model, effort } = options
  const config: Json = {
    'features.shell_tool': false, 'features.multi_agent': false, 'features.apps': false, 'features.plugins': false, web_search: 'disabled',
  }
  await withJsonLineProcess(executable, cwd, env, [...args, 'app-server'], signal, async (write, read) => {
    let serial = 0
    let observe: ((message: Json) => void) | undefined
    function event(message: Json) {
      if (message.method && message.id !== undefined) {
        write({ id: message.id, error: { code: -32601, message: 'Side questions do not authorize tool requests' } })
        return
      }
      observe?.(message)
    }
    async function call(method: string, params: Json) {
      const id = ++serial
      write({ id, method, params })
      for (;;) {
        const message = await read()
        if (message.id !== id || message.method) { event(message); continue }
        if (message.error) throw failed()
        return object(message.result)
      }
    }
    await call('initialize', { clientInfo: { name: 'lingnet-side', version: '2' }, capabilities: { experimentalApi: true } })
    write({ method: 'initialized' })
    const settings = await call('config/read', { includeLayers: false })
    if (!settings.config || typeof settings.config !== 'object' || Array.isArray(settings.config)) throw failed()
    for (const name of Object.keys(object(object(settings.config).mcp_servers))) {
      if (!/^[\w-]{1,120}$/.test(name)) throw failed()
      config[`mcp_servers.${name}.enabled`] = false
    }
    const fork = await call('thread/fork', { threadId: nativeId, cwd, model, sandbox: 'read-only', approvalPolicy: 'never',
      ephemeral: true, excludeTurns: true, config,
      developerInstructions: '这是独立旁问。只回答所问，不继续主任务，不调用工具，不创建目标。' })
    const threadId = str(object(fork.thread).id)
    const policy = object(fork.sandbox)
    if (!/^[a-z0-9][\w-]{1,99}$/i.test(threadId) || threadId === nativeId ||
      fork.approvalPolicy !== 'never' || policy.type !== 'readOnly' || policy.networkAccess === true) throw failed()
    let previousTurn = ''
    for (let prompt = await next(); prompt; prompt = await next()) {
      signal.throwIfAborted()
      const started = Date.now()
      const items = new Map<string, string>()
      let turnId = '', completed = false, bytes = 0
      observe = message => {
        const params = object(message.params), turn = object(params.turn)
        if (params.threadId !== threadId) return
        const incoming = str(params.turnId ?? turn.id)
        if (!incoming || incoming === previousTurn || (turnId && turnId !== incoming)) return
        turnId = incoming
        if (message.method === 'item/completed') {
          const item = object(params.item)
          if (item.type !== 'agentMessage' || typeof item.text !== 'string' || typeof item.id !== 'string') return
          const before = items.get(item.id)?.length ?? 0
          bytes += item.text.length - before
          if (bytes > 800_000) throw failed()
          items.set(item.id, item.text)
        }
        if (message.method === 'turn/completed') {
          if (turn.status !== 'completed') throw failed()
          completed = true
        }
      }
      const input = [{ type: 'text', text: prompt.question || '请看附图。' }, ...prompt.images.map(image => ({
        type: 'image', url: `data:${imageMime(image.bytes)};base64,${Buffer.from(image.bytes).toString('base64')}`,
      }))]
      const turn = await call('turn/start', { threadId, input, model, effort })
      const observed = str(object(turn.turn).id)
      if (!observed || (turnId && turnId !== observed)) throw failed()
      turnId = observed
      while (!completed) event(await read())
      observe = undefined
      previousTurn = observed
      const answer = [...items.values()].join('\n\n').trim()
      if (!answer) throw failed()
      report({ answer, durationMs: Date.now() - started })
    }
  })
}
