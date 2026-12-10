import type { IncomingMessage, ServerResponse } from 'node:http'
import { imageMime, type AttachmentBytes } from '../src/attachments.ts'
import type { Harness, SessionRef, Viewer } from '../src/domain.ts'
import type { LiveClaudeTerminals } from './live-terminals.ts'
import type { QueuePlanner } from './queue-planner.ts'
import type { RouteModule } from './plugin.ts'
import { ServiceError } from './service-error.ts'
import { terminalRequestId, terminalWrite, type TerminalDelivery } from './terminal-delivery.ts'
import { terminalImagePlan, terminalImages, type TerminalImageFiles } from './terminal-images.ts'
import type { TerminalOutbox } from './terminal-outbox.ts'
import { defaultTerminalPlan, terminalPlanSettings, type TerminalPlanSettings, type TerminalQueuePlans } from './terminal-queue-plans.ts'
import type { TerminalRecovery } from './terminal-recovery.ts'

type LiveTerminal = NonNullable<Awaited<ReturnType<LiveClaudeTerminals['find']>>>
type TerminalArchive = Parameters<LiveClaudeTerminals['archivedConversation']>[0]

/** 终端只读接口拿到的宿主能力；会话可见性与实时标签由内核先解析。 */
export interface TerminalRouteContext {
  method: string
  names: readonly string[]
  target: SessionRef
  viewer?: Viewer
  url: URL
  res: ServerResponse
  send(res: ServerResponse, status: number, data: unknown): void
  live?: LiveTerminal
  liveTerminals: LiveClaudeTerminals
  archive?: TerminalArchive
  closing: boolean
  migrationHolding(): boolean
  delivery?: TerminalDelivery
  outbox?: TerminalOutbox
  recovery?: TerminalRecovery
  plans?: TerminalQueuePlans
  planner?: QueuePlanner
}

/** 终端发件箱、续流与排程的只读视图；写入路径仍留在内核。 */
export const terminalRoutes: RouteModule<TerminalRouteContext> = {
  id: 'terminal-read',
  async handle({ method, names, target, viewer, url, res, send, live, liveTerminals, archive, closing,
    migrationHolding, delivery, outbox, recovery, plans, planner }) {
    if (method !== 'GET') return false
    const part = names[4]
    if (part === 'terminal-queue-image' && names.length === 7 && live?.tab &&
        target.id.startsWith('local-iterm-') && outbox) {
      const slot = Number(names[6])
      const digest = url.searchParams.get('digest') ?? ''
      if (!/^\d+$/.test(names[6]!) || !Number.isSafeInteger(slot) || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new ServiceError(404, '终端待发图片不存在')
      }
      const bytes = outbox.queuedImage(target, terminalRequestId(names[5]), slot, digest)
      const mime = bytes && imageMime(bytes)
      if (!mime) throw new ServiceError(404, '终端待发图片不存在')
      // 队列图片以内容摘要命名，字节变化会换地址。
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=31536000, immutable',
        Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff' })
      res.end(bytes)
      return true
    }
    if (live?.tab && delivery && target.id.startsWith('local-iterm-') && names.length === 5) {
      if (part === 'terminal-delivery') {
        const receipt = delivery.status(target)
        send(res, 200, receipt && /^terminal-(?:queue|auto):/.test(receipt.id) ? null : receipt)
        return true
      }
      if (part === 'terminal-recovery' && recovery) {
        send(res, 200, recovery.status(target))
        return true
      }
      if (part === 'terminal-queue' && outbox) {
        const unattachedComments = outbox.unattachedComments(target)
        const settings = outbox.modelSettings(live.process.sessionId)
        send(res, 200, { items: outbox.list(target), paused: outbox.paused(target),
          ...(settings ? { settings } : {}),
          ...(plans && planner ? { autoPlan: plans.settings(live.process.sessionId).settings,
            plan: planner.view(target) } : {}),
          ...(unattachedComments.length ? { unattachedComments } : {}) })
        return true
      }
    }
    if (names.length === 4) {
      if (!live && archive) {
        send(res, 200, await liveTerminals.archivedConversation(archive))
        return true
      }
      if (!live) throw new ServiceError(404, '终端会话不可见')
      const conversation = await liveTerminals.conversation(live,
        { reader: viewer?.id ?? '', remember: !closing && !migrationHolding() })
      send(res, 200, { ...conversation, session: { ...conversation.session,
        terminalInput: delivery && live.tab ? true : undefined } })
      return true
    }
    if (names.length === 5 && part === 'history') {
      const cursor = url.searchParams.get('before') ?? '-1'
      const before = cursor.startsWith('t.') ? cursor : Number(cursor)
      if (typeof before === 'number' && (!Number.isSafeInteger(before) || before < 0)) throw new ServiceError(400, '历史游标无效')
      if (archive) {
        send(res, 200, await liveTerminals.archivedHistory(archive, before))
        return true
      }
      if (live) {
        send(res, 200, await liveTerminals.history(live, before))
        return true
      }
    }
    if (live && names.length === 5 && part === 'terminal-screen') {
      const screen = await liveTerminals.screen(live).catch(() => undefined)
      if (screen) {
        send(res, 200, screen)
        return true
      }
    }
    return false
  },
}

export interface TerminalPlanOptions {
  cwd: string | undefined
  model: string | undefined
  effort: string | undefined
  supplier: string | undefined
  history: { role: 'user' | 'assistant'; text: string }[] | undefined
}

/** 终端写入需要的宿主策略：鉴权、关闭/交接状态、运行器与排程装配仍由内核提供。 */
export interface TerminalWriteHost {
  verify(req: IncomingMessage): Promise<void>
  closing(): boolean
  dispatchHeld(): boolean
  migrationHolding(): boolean
  restartPending(): boolean
  legacyAutomatic: boolean
  runnerAvailable(ai: Harness): boolean
  planBaseline(thread: string): TerminalPlanSettings | null
  planningOptions(live: LiveTerminal, settings: TerminalPlanSettings): Promise<TerminalPlanOptions>
  admitPlan(options: TerminalPlanOptions): Parameters<TerminalQueuePlans['apply']>[5]
  publish(target: SessionRef): void
  signal: AbortSignal
}

export interface TerminalWriteContext {
  req: IncomingMessage
  method: string
  names: readonly string[]
  target: SessionRef
  viewer?: Viewer
  res: ServerResponse
  send(res: ServerResponse, status: number, data: unknown): void
  live: LiveTerminal
  liveTerminals: LiveClaudeTerminals
  delivery: TerminalDelivery
  outbox?: TerminalOutbox
  recovery?: TerminalRecovery
  plans?: TerminalQueuePlans
  planner?: QueuePlanner
  files?: TerminalImageFiles
  readPayload(req: IncomingMessage, part: string): Promise<{ data: any; form?: FormData }>
  uploads(form: FormData): Promise<readonly AttachmentBytes[]>
  host: TerminalWriteHost
}

const writeParts = new Set(['terminal-input', 'terminal-key', 'terminal-review',
  'terminal-queue', 'terminal-queue-review', 'terminal-queue-pause',
  'terminal-queue-barrier', 'terminal-queue-model', 'terminal-queue-move',
  'terminal-queue-remove', 'terminal-queue-comment', 'terminal-queue-edit', 'terminal-queue-plan',
  'terminal-queue-guide',
  'terminal-recovery-review', 'terminal-renew', 'terminal-renew-cancel'])

/** 终端输入与发件箱写入；鉴权、关闭状态和排程装配通过宿主接口获取。 */
export const terminalWriteRoutes: RouteModule<TerminalWriteContext> = {
  id: 'terminal-write',
  async handle({ req, method, names, target, viewer, res, send, live, liveTerminals, delivery,
    outbox, recovery, plans, planner, files, readPayload, uploads, host }) {
    const part = names[4] ?? ''
    if (method !== 'POST' || !writeParts.has(part)) return false
    const { data, form } = await readPayload(req, part)
    await host.verify(req)
    if (host.closing()) throw new ServiceError(503, '终端服务正在关闭')
    if (part === 'terminal-renew' && recovery) {
      const available = () => !host.closing() && !host.migrationHolding() && !host.restartPending() &&
        planner?.view(target)?.state !== 'running' && !outbox?.legacyRecoveryBlocked(target) &&
        !outbox?.list(target).some(item => item.state === 'sending' || item.state === 'confirming' || item.state === 'uncertain')
      if (!available()) throw new ServiceError(409, '请先处理标签当前的输入或排程')
      const state = await recovery.startManual(target, terminalRequestId(data?.request_id),
        live.process.sessionId, available, host.signal)
      host.publish(target)
      send(res, 202, state)
      return true
    }
    if ((part === 'terminal-input' || part === 'terminal-key' || part === 'terminal-queue-plan') && recovery?.manualActive(target)) {
      throw new ServiceError(409, '终端正在换新')
    }
    if (part === 'terminal-queue-plan' && plans && planner && outbox) {
      if (host.dispatchHeld() || (host.legacyAutomatic && outbox.waitingLegacySources().has(live.process.sessionId))) {
        throw new ServiceError(409, '终端正在交接，请稍后再排程')
      }
      const thread = live.process.sessionId
      if (data?.action === 'configure') {
        if (typeof data.enabled !== 'boolean') throw new ServiceError(400, '自动排程状态无效')
        const settings = data.settings === undefined ? plans.settings(thread).settings ??
          host.planBaseline(thread) ?? defaultTerminalPlan
          : terminalPlanSettings(data.settings)
        if (!settings) throw new ServiceError(400, '自动排程配置无效')
        plans.set(thread, data.enabled ? settings : null)
        planner.cancelAutomatic(target)
      } else if (data?.action === 'dismiss') {
        const plan = planner.view(target)
        if (plan && plan.state !== 'running') planner.dismiss(target, plan.id)
      } else if (data?.action === 'start') {
        if (!host.runnerAvailable(target.ai)) throw new ServiceError(409, '当前运行器未启用')
        const settings = plans.settings(thread).settings ?? defaultTerminalPlan
        const options = await host.planningOptions(live, settings)
        if (host.closing() || host.dispatchHeld() || (await liveTerminals.find(target))?.process.sessionId !== thread) {
          throw new ServiceError(409, '终端状态已变化，请重新排程')
        }
        send(res, 202, planner.start(target, plans.capture(target), options, {
          mode: 'immediate', apply: (rows, order, parallel) => {
            if (host.dispatchHeld()) throw new ServiceError(409, '终端正在交接')
            return plans.apply(target, thread, rows, order, parallel, host.admitPlan(options))
          },
        }))
        return true
      } else throw new ServiceError(400, '终端排程操作无效')
      send(res, 200, { ok: true })
      return true
    }
    if (host.legacyAutomatic && (part === 'terminal-queue' || part === 'terminal-queue-pause' || part === 'terminal-queue-barrier' ||
        part === 'terminal-queue-model' || part === 'terminal-queue-move' || part === 'terminal-queue-edit' ||
        part === 'terminal-queue-guide') &&
        outbox?.waitingLegacySources().has(live.process.sessionId)) {
      throw new ServiceError(409, '原终端发件箱等待绑定到当前标签')
    }
    if (part === 'terminal-queue-pause' && outbox) {
      if (typeof data?.paused !== 'boolean') throw new ServiceError(400, '终端发件箱暂停状态无效')
      outbox.pause(target, data.paused)
      if (data.paused) planner?.cancelAutomatic(target)
      send(res, 200, { ok: true })
      return true
    }
    const id = terminalRequestId(data?.request_id)
    const images = form ? terminalImages(await uploads(form)) : []
    const placement = part === 'terminal-queue-move' || part === 'terminal-queue-barrier' || part === 'terminal-queue-model'
      ? data?.placement : undefined
    if (placement !== undefined && placement?.side !== 'before' && placement?.side !== 'after') {
      throw new ServiceError(400, '终端队列位置无效')
    }
    const position = placement && { anchor: terminalRequestId(placement.anchor), side: placement.side }
    if (part === 'terminal-renew-cancel' && recovery) {
      recovery.cancelManual(target, id)
    } else if (part === 'terminal-recovery-review' && recovery) {
      if (typeof data?.delivered !== 'boolean') throw new ServiceError(400, '终端续流核对结果无效')
      recovery.review(target, id, data.delivered)
    } else if (part === 'terminal-queue-remove' && outbox) {
      outbox.remove(target, id)
    } else if (part === 'terminal-queue-guide' && outbox) {
      outbox.guideMessage(target, id)
    } else if (part === 'terminal-queue-edit' && outbox) {
      const action = data?.action
      if (action !== 'start' && action !== 'cancel' && action !== 'save') throw new ServiceError(400, '终端编辑操作无效')
      const token = terminalRequestId(data?.edit_token)
      if (action === 'save') {
        if (typeof data?.text !== 'string' || !Array.isArray(data.retain) || data.retain.length > 10 ||
            (data.imageNumbering !== undefined && data.imageNumbering !== 'final') ||
            data.retain.some((slot: unknown) => !Number.isInteger(slot))) throw new ServiceError(400, '终端编辑内容无效')
        const receiptRequested = data.operation !== undefined || data.revision !== undefined
        if (receiptRequested && (typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision))) {
          throw new ServiceError(400, '终端改稿原始版本无效')
        }
        outbox.editMessage(target, id, token, action, { text: data.text, retain: data.retain,
          files: images, imageNumbering: data.imageNumbering, receipt: receiptRequested
            ? { operation: terminalRequestId(data.operation), revision: data.revision, actor: viewer?.id ?? '' } : undefined })
      } else outbox.editMessage(target, id, token, action)
    } else if (part === 'terminal-queue-move' && outbox) {
      if (!position) throw new ServiceError(400, '缺少终端队列位置')
      outbox.move(target, id, position)
    } else if (part === 'terminal-queue-comment' && outbox) {
      const { action } = data
      if (action !== 'create' && action !== 'edit' && action !== 'remove') throw new ServiceError(400, '终端批注操作无效')
      outbox.changeComment(target, id, terminalRequestId(data.comment_id), action, data, viewer?.name)
    } else if (part === 'terminal-queue-barrier' && outbox) {
      if (typeof data?.edit !== 'boolean' || (data.edit && position)) throw new ServiceError(400, '暂停器操作无效')
      outbox.setPauseControl(target, id, data.resumeAt, data.edit, position)
    } else if (part === 'terminal-queue-model' && outbox) {
      if (typeof data?.edit !== 'boolean' || (data.edit && position)) throw new ServiceError(400, '终端模型控制操作无效')
      outbox.setModelControl(target, id, data.settings, data.edit, position)
    } else if (part === 'terminal-queue' && outbox) {
      if (typeof data?.text !== 'string' || (data.guide !== undefined && typeof data.guide !== 'boolean')) {
        throw new ServiceError(400, '终端队列消息无效')
      }
      outbox.enqueue(target, id, data.text, images, undefined, data.guide === true)
    } else if (part === 'terminal-queue-review' && outbox) {
      if (typeof data?.delivered !== 'boolean') throw new ServiceError(400, '终端核对结果无效')
      outbox.review(target, id, data.delivered)
    } else if (part === 'terminal-review') {
      if (typeof data?.delivered !== 'boolean') throw new ServiceError(400, '终端核对结果无效')
      delivery.reconcile(target, id, data.delivered)
    } else if (part === 'terminal-key' && data?.choice !== undefined) {
      const { key, choice } = data
      if (typeof key !== 'string' || !/^[1-9]$/.test(key) || typeof choice !== 'string' || !/^[a-f0-9]{64}$/.test(choice)) {
        throw new ServiceError(400, '终端选择无效')
      }
      const input = { ...terminalWrite(data, true), intent: JSON.stringify(['choice', choice, key]) }
      let stale = false
      try {
        await delivery.send(target, id, input, async current => {
          const result = await liveTerminals.answerChoice(target, key, choice, input.parts, current)
          stale = result === 'stale'
          return result === true
        })
      } catch (error) {
        if (stale) throw new ServiceError(412, '终端选择已变化，请重新核对')
        throw error
      }
    } else {
      let input
      if (images.length) {
        if (typeof data?.text !== 'string' || (data.submit !== undefined && typeof data.submit !== 'boolean')) {
          throw new ServiceError(400, '终端图片输入无效')
        }
        const plan = terminalImagePlan(data.text, images, data.submit !== false)
        try { input = await files!.prepare(plan) }
        catch { throw new ServiceError(503, '终端图片暂不能写入工作区') }
      } else input = terminalWrite(data, part === 'terminal-key')
      if (recovery?.manualActive(target)) throw new ServiceError(409, '终端正在换新')
      await delivery.send(target, id, input, current => liveTerminals.write(target, input.parts, input.submit, current))
    }
    send(res, 200, { ok: true })
    return true
  },
}
