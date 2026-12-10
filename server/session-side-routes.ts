import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Repository } from './repository.ts'
import type { RouteModule } from './plugin.ts'
import type { SessionRef, Viewer } from '../src/domain.ts'
import type { NativeRunner } from './harness.ts'
import type { HostedThreadBinding } from './legacy-hosted-threads.ts'
import { effortLevels } from '../src/runtime-efforts.ts'
import { ServiceError } from './service-error.ts'
import { sidePrompt, type CodexSideBranches } from './side-questions.ts'

/** 旁问只依赖运行器与宿主线程；会话解析、鉴权和关闭/迁移闸门留在内核。 */
export interface SessionSideRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  names: readonly string[]
  target: SessionRef
  viewer?: Viewer
  repo: Repository
  key: string
  send(res: ServerResponse, status: number, data: unknown): void
  labeled(value: unknown, max: number): string
  /** 旁问图片请求可到 24MB，内核只提供受限读取，不暴露通用 body 解析。 */
  readJson(req: IncomingMessage, limit: number): Promise<any>
  runner: NativeRunner
  closing: boolean
  holding(): boolean
  sideBranches: CodexSideBranches
  claudeSides: Set<AbortController>
  original?: HostedThreadBinding
}

export const sessionSideRoutes: RouteModule<SessionSideRouteContext> = {
  id: 'session-side-questions',
  async handle({ req, res, method, names, target, viewer, repo, key, send, labeled, readJson,
    runner, closing, holding, sideBranches, claudeSides, original }) {
    if (names[4] !== 'side-questions' || (target.ai !== 'codex' && target.ai !== 'claude-code')) return false
    if (closing || holding()) throw new ServiceError(503, '旁问暂时停派')
    const owner = viewer?.id ?? ''
    if (target.ai === 'codex' && method === 'DELETE' && names.length === 6) {
      sideBranches.close(key, owner, labeled(names[5], 100))
      send(res, 200, { ok: true })
      return true
    }
    if (method !== 'POST' || names.length !== 5) throw new ServiceError(405, '旁问接口不支持此操作')
    const data = await readJson(req, 24 * 1024 ** 2)
    if (closing || holding()) throw new ServiceError(503, '旁问暂时停派')
    const prompt = sidePrompt(data)
    const conversation = repo.conversation(target, viewer)
    const { cwd, model, effort } = conversation.session
    const thread = repo.nativeThread(target)
    if (!thread || !repo.runtimeAvailable(target)) throw new ServiceError(409, '该会话暂无可旁问的原生上下文')
    const sideId = data.sideId === undefined ? undefined : labeled(data.sideId, 100)
    if (target.ai === 'claude-code' && sideId) throw new ServiceError(422, 'Claude Code 旁问是单轮')
    if (target.ai === 'claude-code' && claudeSides.size >= 8) throw new ServiceError(429, '旁问数量已达上限')
    const control = new AbortController()
    const disconnect = () => { if (!res.writableEnded) control.abort() }
    res.once('close', disconnect)
    const prepare = async (signal: AbortSignal) => {
      signal.throwIfAborted()
      repo.requireSessionRole(target, 'edit', viewer)
      if (original && original.target.id === thread.nativeId && (thread.supplier ?? null) === original.supplier &&
          !repo.hostedThreadInstalled(target)) await runner.restoreHostedThread(original, signal)
    }
    if (target.ai === 'claude-code') claudeSides.add(control)
    // A provider can take longer than the host proxy's idle timeout. Whitespace keeps
    // the JSON response alive without exposing partial answers or reissuing the turn.
    const heartbeat = req.headers.accept === 'application/vnd.lingnet.side+json' ? setInterval(() => {
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      res.write('\n')
    }, 15_000).unref() : undefined
    try {
      let result
      if (target.ai === 'codex') {
        result = await sideBranches.ask(key, owner, sideId, prompt, async (next, report, signal) => {
          await prepare(signal)
          await runner.runSide(thread, cwd, model, effort, next, report, signal)
        }, control.signal)
      } else {
        const signal = AbortSignal.any([control.signal, AbortSignal.timeout(300_000)])
        const started = Date.now()
        await prepare(signal)
        const catalog = runner.models(target.ai, thread.supplier)
        const selected = model && catalog?.models.includes(model) ? model : undefined
        const reply = await runner.run({ ai: 'claude-code', ...thread, cwd, model: selected,
          effort: effort && effortLevels(catalog, selected).includes(effort) ? effort : undefined, claudeSide: true,
          prompt: '这是独立旁问。只回答所问，不继续主任务，不调用工具。\n\n' + (prompt.question || '请看附图。'),
          files: prompt.images, signal, delta() {} })
        if (!reply.text.trim()) throw new ServiceError(502, '运行器没有返回旁问答复')
        result = { answer: reply.text, durationMs: Date.now() - started }
      }
      repo.requireSessionRole(target, 'edit', viewer)
      if (res.headersSent) {
        res.end(JSON.stringify(result))
        return true
      }
      send(res, 200, result)
      return true
    } catch (error) {
      const failure = error instanceof ServiceError ? error : new ServiceError(502, '运行器未完成旁问，请重试')
      if (res.destroyed) return true
      if (res.headersSent) {
        res.end(JSON.stringify({ status: failure.status, detail: failure.message }))
        return true
      }
      throw failure
    } finally {
      clearInterval(heartbeat)
      res.removeListener('close', disconnect)
      claudeSides.delete(control)
    }
  },
}
