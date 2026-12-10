import type { LegacyCheckpoint, LegacyContinuation, MigratedControlRuntime, QueueControl, QueueItem, SessionRef } from '../src/domain.ts'
import { keyOf } from '../src/domain.ts'
import { isDeepStrictEqual } from 'node:util'
import type { LegacyOutbox, LegacyQueue, LegacyQueuedItem, LegacyReceipt, QueuedUpload } from './legacy-reader.ts'
import { ServiceError } from './repository.ts'
import { attemptPrompt, initialAttempt } from './native-recovery.ts'
import { validEffort, validModelId } from './runtime-model.ts'

export function legacyQueueTime(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value * 1000 > 8.64e15) {
    throw new ServiceError(409, '旧版队列时间无效')
  }
  return Math.round(value * 1000)
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Old trigger tags identify ownership and carry no dispatch overrides. */
export function legacyTriggerOptions(row: NonNullable<QueueItem['legacy']>) {
  if (row.kind !== 'message' || !object(row.options) || Object.keys(row.control ?? {}).length) return
  const { session_trigger, maintenance_agent } = row.options
  const name = session_trigger ?? maintenance_agent
  if (typeof name !== 'string' || !name.trim() || name.includes('\0') || name.length > 160 ||
      Object.keys(row.options).some(key => key !== 'session_trigger' && key !== 'maintenance_agent') ||
      ('session_trigger' in row.options && session_trigger !== name) ||
      ('maintenance_agent' in row.options && maintenance_agent !== name)) return
  return { name, options: {
    ...(session_trigger === undefined ? {} : { session_trigger: name }),
    ...(maintenance_agent === undefined ? {} : { maintenance_agent: name }),
  } }
}

export function legacyQueueControl(row: NonNullable<QueueItem['legacy']>, supplier?: string | null): QueueControl | undefined {
  const options = row.control ?? {}
  if (row.kind === 'pause' && Object.keys(options).every(key => key === 'resume_at')) {
    return { kind: 'pause', resumeAt: options.resume_at ? legacyQueueTime(options.resume_at) : null }
  }
  if (row.kind !== 'model' || Object.keys(options).some(key => !['model', 'effort', 'cwd', 'permission_mode', 'resource'].includes(key))) return
  const { model, effort, cwd, permission_mode: permission, resource } = options
  if ((model !== undefined && model !== '' && !validModelId(model)) ||
      (effort !== undefined && effort !== '' && !validEffort(effort)) ||
      (cwd !== undefined && cwd !== '' && !path(cwd)) ||
      (permission !== undefined && (typeof permission !== 'string' || (permission && !/^[\w-]{1,80}$/.test(permission)))) ||
      (resource !== undefined && (typeof resource !== 'string' || supplier === undefined))) return
  const nextEffort = effort === '' ? null : effort as string | undefined
  const nextModel = model === '' ? null : model as string | undefined
  const runtime: MigratedControlRuntime = {
    ...(resource === undefined ? {} : { supplier }),
    ...(cwd === undefined ? {} : { cwd: cwd === '' ? null : cwd as string }),
    ...(permission === undefined ? {} : { permissionMode: permission || null }),
  }
  if (Object.keys(runtime).length) return { kind: 'model', runtime,
    ...(nextModel === undefined ? {} : { model: nextModel }), ...(nextEffort === undefined ? {} : { effort: nextEffort }) }
  if (nextModel !== undefined) return { kind: 'model', model: nextModel,
    ...(nextEffort === undefined ? {} : { effort: nextEffort }) }
  if (nextEffort !== undefined) return { kind: 'model', effort: nextEffort }
}

export function readLegacyReceipt(source: LegacyReceipt['source'], row: unknown, after: string): LegacyReceipt {
  const valid = (value: unknown): value is string => typeof value === 'string' && !!value.trim() &&
    value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value)
  if (!object(row) || !valid(row.id) || Buffer.compare(Buffer.from(row.id), Buffer.from(after)) <= 0 ||
    (row.request_id !== null && row.request_id !== '' && !valid(row.request_id)) ||
    (row.delivered !== null && typeof row.delivered !== 'boolean')) {
    throw new ServiceError(409, '旧版投递回执含无效或重复记录')
  }
  return { source, id: row.id, requestId: row.request_id ? row.request_id as string : null, delivered: row.delivered }
}

/** Bind independently exported delivery state to the live queue before importing it. */
export function verifyLiveDelivery(live: LegacyQueue, durable: LegacyQueue): LegacyQueue {
  if ((live.holding !== undefined && live.holding !== false) ||
    (live.plan != null && (!object(live.plan) || (live.plan.state !== 'done' && live.plan.state !== 'failed')))) {
    throw new ServiceError(409, '旧版会话仍在排程或处于重启挂起')
  }
  const matches = typeof live.manual_paused === 'boolean' && live.manual_paused === durable.manual_paused &&
    (live.operator_paused === undefined || live.operator_paused === durable.operator_paused) &&
    (live.turn_status === undefined || live.turn_status === durable.turn_status) &&
    (live.autoplan === undefined || live.autoplan === durable.autoplan) &&
    (live.autoplan_settings === undefined || isDeepStrictEqual(live.autoplan_settings, durable.autoplan_settings)) &&
    (live.checkpoint === undefined || isDeepStrictEqual(live.checkpoint, durable.checkpoint)) &&
    live.items.length === durable.items.length &&
    live.items.every((item, index) => {
      const row = durable.items[index]!
      return item.id === row.id && item.state === row.state && item.channel === row.channel && item.text === row.text &&
        (item.kind ?? 'message') === (row.kind ?? 'message') &&
        (item.steer ?? false) === (row.steer ?? false) && (item.editing ?? false) === (row.editing ?? false) &&
        isDeepStrictEqual(item.attachments ?? [], row.attachments ?? []) &&
        (['ai', 'session_id', 'control', 'comments', 'options', 'request_id', 'error',
          'created_at', 'updated_at', 'sent_at', 'not_before'] as const).every(field =>
          item[field] === undefined || isDeepStrictEqual(item[field], row[field]))
    })
  if (!matches) throw new ServiceError(409, '旧版在线发件箱与只读投递快照不一致')
  // Settled plans and terminal failures can live solely in the old process.
  return { ...durable, plan: live.plan, failed_turn: !!(durable.failed_turn || live.failed_turn),
    auto_recovery: durable.auto_recovery ?? live.auto_recovery }
}
const key = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,100}$/.test(value)
const path = (value: unknown): value is string => typeof value === 'string' && value.length <= 32767 &&
  /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value) && !/[\u0000-\u001f]/.test(value)

function uploads(value: unknown): QueuedUpload[] {
  if (!Array.isArray(value) || value.length > 20) throw new ServiceError(409, '旧版附件格式无效')
  return value.map((file: unknown) => {
    if (!object(file) || !path(file.path) || typeof file.name !== 'string' || !file.name ||
      (file.size !== undefined && (!Number.isSafeInteger(file.size) || Number(file.size) < 0))) {
      throw new ServiceError(409, '旧版附件标识无效')
    }
    return { path: file.path, name: file.name, size: file.size as number | undefined,
      mediaType: typeof file.media_type === 'string' && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(file.media_type) ? file.media_type : undefined }
  })
}

function readCheckpoint(value: unknown, status?: string | null): LegacyOutbox['checkpoint'] {
  if (value == null) return undefined
  if (!object(value) || !key(value.run_id) || (value.status !== 'running' && value.status !== 'failed' && value.status !== 'interrupted') ||
    value.status !== status || typeof value.prompt !== 'string' || [...value.prompt].length > 200_000 ||
    (value.native_session_id && !key(value.native_session_id)) || (value.outbox_id && !key(value.outbox_id)) ||
    ['delivered', 'recovery_delivered', 'pending_handoff', 'retry_original', 'resume_requested']
      .some(flag => value[flag] !== undefined && typeof value[flag] !== 'boolean') ||
    (value.handoffs !== undefined && (!Number.isSafeInteger(value.handoffs) || Number(value.handoffs) < 0))) {
    throw new ServiceError(409, '旧版续流检查点无效')
  }
  const evidence: LegacyCheckpoint = {
    runId: value.run_id, status: value.status, startedAt: legacyQueueTime(value.started_at),
    finishedAt: value.finished_at ? legacyQueueTime(value.finished_at) : undefined,
    nativeId: key(value.native_session_id) ? value.native_session_id : undefined,
    outboxId: key(value.outbox_id) ? value.outbox_id : undefined,
    delivered: value.delivered === true, recoveryDelivered: value.recovery_delivered === true,
    pendingHandoff: value.pending_handoff === true, retryOriginal: value.retry_original === true,
    resumeRequested: value.resume_requested === true, awaitingEvidence: !!value.recovery_check,
    handoffs: Number(value.handoffs ?? 0), prompt: value.prompt, options: object(value.options) ? value.options : {},
    error: typeof value.error === 'string' ? value.error : undefined,
  }
  const rawFiles = value.attachments ?? []
  const files = uploads(rawFiles)
  const described = files.length > 0 && Array.isArray(rawFiles) && rawFiles.every((file, index) =>
    object(file) && (file.kind === 'file' || (file.kind === 'image' &&
      /^image\/(?:png|jpeg|gif|webp)$/.test(files[index]?.mediaType ?? ''))) &&
    files[index]?.size !== undefined && !/[\r\n]/.test(files[index]!.name))
  const documents = described ? files.filter((_file, index) => rawFiles[index].kind === 'file') : []
  const nativeImageInputs = described ? files.flatMap((file, index) =>
    rawFiles[index].kind === 'image' ? [{ index, path: file.path, mime: file.mediaType! }] : []) : []
  // The legacy runners append this literal note to the input for non-image files.
  const nativeDocumentText = documents.length ? (
    evidence.prompt + '\n\n附件（已保存在本机）：\n' +
    documents.map(file => `- ${file.path}（${file.name}，${file.size} 字节）`).join('\n')
  ).replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '') : undefined
  return { evidence, files, ...(nativeDocumentText ? { nativeDocumentText } : {}),
    ...(nativeImageInputs.length ? { nativeImageInputs } : {}) }
}

export function planLegacyContinuation(target: SessionRef, checkpoint: LegacyCheckpoint,
  receipts: LegacyReceipt[] | undefined, hasFiles: boolean): LegacyContinuation['plan'] {
  const hold = (reason: string) => ({ action: 'hold' as const, reason })
  if (checkpoint.status === 'interrupted' && !checkpoint.resumeRequested) return hold('旧版任务已中断且尚无继续请求')
  if (checkpoint.status === 'running' || checkpoint.awaitingEvidence) return hold('旧版尚需核对原生运行结果')
  if (!receipts) return hold('缺少旧版持久投递回执')
  const receipt = receipts.find(row => row.source === 'outbox' && row.id === checkpoint.outboxId)
  const accepted = checkpoint.delivered || checkpoint.recoveryDelivered || receipt?.delivered === true
  if (accepted && checkpoint.retryOriginal) return hold('旧版接收证据与重发标记冲突')
  let action: Exclude<LegacyContinuation['plan']['action'], 'hold'>
  let reason: string
  if (checkpoint.pendingHandoff) {
    if (!checkpoint.prompt.trim() && !hasFiles) return hold('缺少开新线程所需的原始任务')
    action = 'new-thread'; reason = '旧版已记录换线程检查点'
  } else if (accepted) {
    if (!checkpoint.nativeId || checkpoint.nativeId !== target.id) return hold('原生线程身份尚未与会话核实')
    action = 'continue-thread'; reason = '旧版已确认接收，可演练继续原线程'
  } else if (checkpoint.retryOriginal && (checkpoint.prompt.trim() || hasFiles)) {
    action = 'retry-original'; reason = '旧版明确记录原始投递待重试'
  } else return hold('缺少原始请求已接收或可重试的明确证据')
  const nativeId = action === 'continue-thread' ? checkpoint.nativeId : undefined
  const input = legacyAttemptInput(action, checkpoint)
  return { action, reason, nativeId, includeOriginal: action !== 'continue-thread', includeAttachments: hasFiles && input.attach }
}

export function legacyAttemptInput(action: Exclude<LegacyContinuation['plan']['action'], 'hold'>, checkpoint: LegacyCheckpoint, context?: string) {
  const nativeId = action === 'continue-thread' ? checkpoint.nativeId : undefined
  const attempt = { ...initialAttempt(nativeId ? { nativeId } : undefined), accepted: action === 'continue-thread',
    phase: action === 'new-thread' ? 'handoff' as const : 'original' as const, generation: checkpoint.handoffs, context }
  return attemptPrompt(attempt, checkpoint.prompt)
}

export function pendingLegacyRows(queue: LegacyQueue, target: SessionRef, sourceStopped = false) {
  if ((queue.manual_paused !== undefined && typeof queue.manual_paused !== 'boolean') ||
    (queue.operator_paused !== undefined && (typeof queue.operator_paused !== 'boolean' ||
      (queue.operator_paused && queue.manual_paused !== true))) ||
    (queue.turn_status != null && typeof queue.turn_status !== 'string')) throw new ServiceError(409, '旧版发件箱状态无效')
  if (queue.holding === true || (object(queue.plan) && queue.plan.state === 'running')) {
    throw new ServiceError(409, '旧版会话仍在排程或处于重启挂起', { cause: new Error(keyOf(target)) })
  }
  const rows = queue.items.filter(row => row.state !== 'sent')
  if ((rows.length || queue.failed_turn || queue.auto_recovery || (queue.turn_status && queue.turn_status !== 'completed')) &&
      !queue.manual_paused && !sourceStopped) {
    throw new ServiceError(409, '旧版发件箱须先暂停，再迁移待确认队列', { cause: new Error(keyOf(target)) })
  }
  if (rows.some(row => row.state === 'sending' ||
      (row.steer && row.state !== 'uncertain' && !sourceStopped))) {
    throw new ServiceError(409, '旧版存在正在投递或可立即执行的引导，队列尚未稳定')
  }
  return rows
}

export function readLegacyOutbox(queue: LegacyQueue, target: SessionRef, sourceStopped = false): LegacyOutbox {
  const rows = pendingLegacyRows(queue, target, sourceStopped)
  const auto = queue.autoplan_settings
  if (queue.autoplan === true && !object(auto)) throw new ServiceError(409, '旧版自动排程需要完整设置快照')
  if ((queue.autoplan !== undefined && typeof queue.autoplan !== 'boolean') ||
    (auto != null && (queue.autoplan !== true || !object(auto) ||
      (auto.model !== undefined && auto.model !== '' && !validModelId(auto.model)) ||
      (auto.effort !== undefined && auto.effort !== '' && !validEffort(auto.effort)) ||
      (auto.resource !== undefined && (typeof auto.resource !== 'string' || auto.resource.length > 160 ||
        auto.resource !== auto.resource.trim() || /[\x00-\x1f\x7f]/.test(auto.resource)))))) {
    throw new ServiceError(409, '旧版自动排程设置无效')
  }
  const recovery = queue.auto_recovery
  if (recovery != null && (!object(recovery) || typeof recovery.pending !== 'boolean' ||
    !Number.isSafeInteger(recovery.attempts) || Number(recovery.attempts) < 0)) throw new ServiceError(409, '旧版续流状态无效')
  const seen = new Set<string>()
  return {
    state: { manualPaused: !!queue.manual_paused, ...(sourceStopped ? { sourceStopped: true as const } : {}),
      ...(queue.operator_paused === undefined ? {} : { operatorPaused: queue.operator_paused }),
      turnStatus: queue.turn_status ?? null,
      failedTurn: !!queue.failed_turn, settings: object(queue.settings) ? queue.settings : {},
      activePlan: queue.plan ?? undefined, autoplan: !!queue.autoplan, hasDeliveryMetadata: !!queue.migration,
      ...(object(auto) ? { autoplanSettings: { model: auto.model as string || undefined,
        effort: auto.effort as string || undefined, resource: auto.resource as string || undefined } } : {}),
      recovery: object(recovery) ? { pending: recovery.pending as boolean, attempts: Number(recovery.attempts),
        retryAt: legacyQueueTime(recovery.retry_at) } : undefined },
    checkpoint: readCheckpoint(queue.checkpoint, queue.turn_status),
    rows: rows.map(row => {
      const kind = row.kind ?? 'message'
      if (!key(row.id) || seen.has(row.id) || row.ai !== target.ai || row.session_id !== target.id ||
        (row.channel !== 'chat' && row.channel !== 'terminal') ||
        (kind !== 'message' && kind !== 'pause' && kind !== 'model') ||
        (row.state !== 'pending' && row.state !== 'failed' && row.state !== 'uncertain') ||
        typeof row.text !== 'string' || [...row.text].length > 200_000 ||
        (row.error != null && typeof row.error !== 'string')) throw new ServiceError(409, '旧版队列包含越界、重复或无效记录')
      seen.add(row.id)
      const control = object(row.control) ? row.control : undefined
      if (kind === 'pause') legacyQueueTime(control?.resume_at ?? 0)
      if (kind === 'model' && (!control || !Object.keys(control).length)) throw new ServiceError(409, '旧版模型切换缺少设置')
      if (!Array.isArray(row.comments)) {
        throw new ServiceError(409, '旧版排队附件或评论格式无效')
      }
      const files = uploads(row.attachments)
      const comments = row.comments.map((comment: unknown) => {
        if (!object(comment) || !key(comment.id) || comment.outbox_id !== row.id || comment.ai !== target.ai ||
          comment.session_id !== target.id || typeof comment.remark !== 'string' || !comment.remark.trim() ||
          [...comment.remark].length > 10_000 || typeof comment.tag !== 'string' || [...comment.tag].length > 40) {
          throw new ServiceError(409, '旧版排队评论归属或内容无效')
        }
        if (comment.author !== undefined && (typeof comment.author !== 'string' || [...comment.author].length > 250 ||
          /[\u0000-\u001f\u007f]/.test(comment.author))) throw new ServiceError(409, '旧版排队评论作者无效')
        return { id: comment.id, remark: comment.remark, tag: comment.tag, createdAt: legacyQueueTime(comment.created_at),
          ...(comment.author ? { author: comment.author } : {}) }
      })
      return { metadata: { id: row.id, state: row.state, kind, channel: row.channel, steer: !!row.steer, editing: !!row.editing,
        requestId: typeof row.request_id === 'string' ? row.request_id : undefined, control,
        updatedAt: row.updated_at === undefined ? undefined : legacyQueueTime(row.updated_at),
        sentAt: row.sent_at ? legacyQueueTime(row.sent_at) : undefined,
        options: object(row.options) ? row.options : undefined }, text: row.text, error: row.error || undefined,
        createdAt: legacyQueueTime(row.created_at), notBefore: row.not_before ? legacyQueueTime(row.not_before) : undefined, files, comments
      } satisfies LegacyQueuedItem
    }),
  }
}
