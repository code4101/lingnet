import { createHash, randomUUID } from 'node:crypto'
import { harnesses, type Harness, type RuntimeModels, type SessionRef } from '../src/domain.ts'
import type { Repository } from './repository.ts'
import { peerNodeId } from './peer-identity.ts'
import { validModelId } from './runtime-model.ts'
import { ServiceError } from './service-error.ts'
import { peerTaskFolder, type PeerTaskExecution } from './peer-task-queue.ts'
import { peerRoles, type PeerDeviceConfig, type PeerPermission } from '../src/peer-device.ts'

export { peerTaskFolder }
export const peerCodexFolder = peerTaskFolder('codex')
export interface PeerTaskRuntimes {
  defaultRuntime: Harness
  catalog(runtime: Harness): RuntimeModels | undefined
  execution?: PeerTaskExecution
  allowsPermission?: (runtime: Harness, permission: PeerPermission) => boolean
}
const requestTypes = ['ask', 'diagnose', 'delegate', 'repair'] as const
const requesterKinds = ['device', 'user', 'system'] as const
const requestLabels = { ask: '', diagnose: '排查', delegate: '委托修改', repair: '修复' }

export function peerTaskInstructions(device: Readonly<PeerDeviceConfig>, nodeId: string) {
  const duty = device.role === 'secretary'
    ? '作为用户的秘书管家，整理信息、跟进事项、对接消息，把需要用户决定的事情列清楚。'
    : '作为本机设备主体，核对本机状态，并在当前运行权限内处理其他设备的请求。'
  return [
    duty,
    `本节点：${device.name}（${nodeId}），角色：${peerRoles[device.role]}`,
    device.deviceRole ? '设备职责：' + device.deviceRole : '',
    device.localContext ? '本机上下文：' + device.localContext : '',
    device.responsibilities ? '负责事项：' + device.responsibilities : '',
    device.roleNotes ? '角色补充：' + device.roleNotes : '',
    '根据实际证据回复，说明未核实事项，保护凭据及访问边界。',
  ].filter(Boolean).join('\n')
}

export function peerTaskPrompt(turn: NonNullable<ReturnType<Repository['peerTask']>>, mode: 'first' | 'continued' | 'merge') {
  const who = turn.requester.display_name || turn.requester.id || '其他设备'
  const label = requestLabels[turn.request_type]
  const sender = who + (label ? `（${label}）` : '')
  if (mode === 'merge') return `${sender}补充（并入正在做的这一轮）：\n\n${turn.instruction}`
  const context = Object.fromEntries(Object.entries(turn.context).filter(([key]) =>
    !['_lingnet', '_lingnet_resumes', 'request_id', 'merged_into'].includes(key)))
  const source = mode === 'first' ? `灵网会话 ${turn.session_id}，来自 ${sender}` : sender
  const extra = Object.keys(context).length ? `\n\n附带上下文：${JSON.stringify(context)}` : ''
  return `${source}：\n\n${turn.instruction}${extra}`
}

function record(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new ServiceError(422, '节点任务需要 JSON 对象')
  return input as Record<string, unknown>
}

function string(input: unknown, limit: number) {
  if (input === undefined || input === null) return ''
  if (typeof input !== 'string' || input.length > limit || input.includes('\0')) throw new ServiceError(422, '节点任务字段格式或长度无效')
  return input
}

function choice<T extends string>(input: unknown, values: readonly T[], fallback: T): T {
  if (input === undefined) return fallback
  const result = values.find(value => value === input)
  if (!result) throw new ServiceError(422, '节点任务类型或请求方类型无效')
  return result
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_, part) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.keys(part).sort().map(key => [key, part[key]])) : part)).digest('hex')
}

export function admitPeerTask(repo: Repository, nodeId: string, runtimes: PeerTaskRuntimes, input: unknown, sessionId?: string) {
  const data = record(input)
  const who = data.requester === undefined ? {} : record(data.requester)
  const requester = { kind: choice(who.kind, requesterKinds, 'device'), id: string(who.id, 100),
    display_name: string(who.display_name, 120), session: string(who.session, 120) }
  const instruction = string(data.instruction, 80_000)
  if (!instruction.trim() || Buffer.byteLength(instruction) > 80_000) throw new ServiceError(422, '需要有效任务正文')
  const requestType = choice(data.request_type, requestTypes, 'ask')
  const context = data.context === undefined ? {} : record(data.context)
  const requestId = string(context.request_id, 100)
  if (requestId && !peerNodeId.test(requestId)) throw new ServiceError(422, '固定请求编号无效')
  if (context._lingnet !== undefined) {
    const trace = record(context._lingnet)
    if (trace.hops !== undefined && (typeof trace.hops !== 'number' || !Number.isInteger(trace.hops) || trace.hops < 0 || trace.hops > 3)) {
      throw new ServiceError(422, '节点调用链跳数无效')
    }
  }
  if (data.steer !== undefined && typeof data.steer !== 'boolean') throw new ServiceError(422, '并入选项无效')
  const steer = data.steer === true && sessionId !== undefined
  if (Object.hasOwn(context, 'merged_into')) throw new ServiceError(422, '并入目标由接待端确认')
  const explicitRuntime = data.runtime == null ? undefined : choice(data.runtime, harnesses, runtimes.defaultRuntime)
  const requested = data.model == null ? null : data.model
  if (requested !== null && !validModelId(requested)) throw new ServiceError(422, '接待模型名称无效')
  const migrated = requestId ? repo.legacyPeerTaskReceipt(requestId) : undefined
  if (migrated) {
    const merged = steer && Object.hasOwn(migrated.context, 'merged_into')
    if ((sessionId && migrated.session_id !== sessionId) || migrated.instruction !== instruction || migrated.request_type !== requestType ||
      migrated.requester.id !== requester.id || (migrated.requester.session ?? '') !== requester.session ||
      (!merged && ((explicitRuntime && migrated.runtime !== explicitRuntime) || (requested && migrated.model !== requested)))) {
      throw new ServiceError(409, '消息编号已用于另一条旧版提交')
    }
    const target = { ai: harnesses.find(ai => ai === migrated.runtime) ?? runtimes.defaultRuntime, id: migrated.session_id }
    return { session: target, steer: false, turnId: migrated.id,
      response: sessionId ? migrated : { ...repo.peerTaskSession(target.id, nodeId), turns: [migrated] } }
  }
  const prior = sessionId ? repo.peerTaskSession(sessionId, nodeId) : undefined
  if (sessionId && !prior) throw new ServiceError(404, '接待会话不存在')
  const title = prior?.title ?? (string(data.title, 120).trim() || [...instruction.trim().split(/\r?\n/, 1)[0]!].slice(0, 60).join(''))
  const key = requestId ? hash(requestId) : randomUUID()
  const turnId = 'peer-turn-' + key
  const fingerprint = hash({ sessionId, requester, requestType, instruction, context, requested, title,
    ...(steer ? { steer } : {}),
    ...(explicitRuntime && explicitRuntime !== 'codex' ? { runtime: explicitRuntime } : {}) })
  const existing = repo.replayPeerTask(turnId, fingerprint, explicitRuntime)
  const target: SessionRef = { ai: existing?.runtime ?? explicitRuntime ?? runtimes.defaultRuntime,
    id: sessionId ?? 'peer-session-' + key }
  const response = (turn: NonNullable<ReturnType<Repository['peerTask']>>) => ({ session: target,
    steer: steer && !existing, turnId, response: sessionId ? turn : { ...repo.peerTaskSession(target.id, nodeId), turns: [turn] } })
  if (existing) return response(existing)
  const catalog = runtimes.catalog(target.ai)
  if (!catalog) throw new ServiceError(422, '该接待端未启用所选运行器')
  const permission = runtimes.execution?.permission ?? 'default'
  if (runtimes.allowsPermission && !runtimes.allowsPermission(target.ai, permission)) {
    throw new ServiceError(409, '所选权限未在接待运行器中开放')
  }
  const existingWorkspace = repo.hasSession(target)
  if (existingWorkspace && !repo.isPeerTaskWorkspace(target)) throw new ServiceError(409, '节点接待会话编号已被占用')
  const selection = existingWorkspace ? { session: target }
    : { draft: { ...target, parent: null, folder: peerTaskFolder(target.ai) } }
  repo.submit(turnId, selection, instruction, [], undefined,
    { requested, allowed: catalog.models, defaultModel: catalog.defaultModel, supplier: null,
      effort: null, ...(target.ai === 'codex' ? { sandbox: permission === 'acceptEdits' ? 'workspace-write' as const : 'read-only' as const } : {}) },
    { session: target, title, requester, requestType, instruction, context, fingerprint, model: requested ?? catalog.defaultModel ?? null,
      execution: runtimes.execution })
  return response(repo.peerTask(turnId)!)
}
