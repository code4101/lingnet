import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, relative } from 'node:path'
import { keyOf, type Harness, type SessionRef, type Viewer } from '../src/domain.ts'
import type { HostedThreadBinding } from './legacy-hosted-threads.ts'
import { planLegacyPeerThreadBindings } from './legacy-peer-task-takeover.ts'
import type { RouteModule } from './plugin.ts'
import type { Repository } from './repository.ts'
import { ServiceError } from './service-error.ts'

type LegacyPeerTasks = Parameters<typeof planLegacyPeerThreadBindings>[0]

/** 节点任务线程绑定补迁；原始线程证明与运行目录能力由内核提供。 */
export interface LegacyPeerThreadRouteContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  pathname: string
  viewer?: Viewer
  launcherVerified: boolean
  splitPeerTransport: boolean
  nodeId?: string
  archive?: LegacyPeerTasks
  peerDeviceReady: boolean
  workdir?: string
  runner?: {
    defaultCheckpointHome(ai: Harness): string | undefined
    matchesCheckpointHome(ai: Harness, supplier: string | undefined, home: string): boolean
  }
  forRun(pinned?: string, peerReception?: boolean): string
  originalThread(target: SessionRef): HostedThreadBinding | undefined
  permitsLocalOperator(req: IncomingMessage, filename: string): Promise<boolean>
  repo: Repository
  closing: boolean
  holding(): boolean
  broadcast(event: { type: 'catalog' }): void
  jsonBody(req: IncomingMessage): Promise<any>
  send(res: ServerResponse, status: number, data: unknown): void
}

export const legacyPeerThreadRoutes: RouteModule<LegacyPeerThreadRouteContext> = {
  id: 'legacy-peer-threads',
  async handle({ req, res, method, pathname, viewer, launcherVerified, splitPeerTransport, nodeId, archive,
    peerDeviceReady, workdir, runner, forRun, originalThread, permitsLocalOperator, repo, closing, holding, broadcast, jsonBody, send }) {
    if (method !== 'POST' || pathname !== '/api/runtime/legacy-peer-task-threads' || !launcherVerified ||
        !splitPeerTransport || !nodeId || !peerDeviceReady || !archive || !runner) return false
    if (!viewer?.superuser || !await permitsLocalOperator(req, '.peer-thread-binding-token')) throw new ServiceError(404, '接口不存在')
    const data = await jsonBody(req)
    if (typeof data?.source !== 'string' || !isAbsolute(data.source) || typeof data.apply !== 'boolean') {
      throw new ServiceError(422, '需要停写源配置目录与验收动作')
    }
    const home = runner.defaultCheckpointHome('claude-code')
    if (!home) throw new ServiceError(409, 'Claude Code 接待配置目录不可用')
    const cwd = forRun(workdir, true)
    const { sourceSha256, bindings, ...counts } = await planLegacyPeerThreadBindings(archive, nodeId,
      data.source, home, cwd, AbortSignal.timeout(90_000), (session, target) => {
        const installed = repo.importedPeerThreadBinding({ ai: target.ai, id: session })
        return !!installed?.owner && keyOf(installed.transcript.target) === keyOf(target)
      })
    if (closing || holding() || cwd !== forRun(workdir, true)) {
      throw new ServiceError(409, '接待工作区在核对期间变化，请重试')
    }
    let existingArchiveOwners = 0, archiveOwnerProofs = 0, unpinnedCombinations = 0
    const owned = bindings.map(binding => {
      const target = binding.transcript.target
      const canonical = originalThread(target)
      const owner = repo.archivedPeerThreadOwner(target)
      const installed = repo.importedPeerThreadBinding({ ai: target.ai, id: binding.session })
      if (canonical) archiveOwnerProofs++
      if (installed?.owner && keyOf(installed.transcript.target) === keyOf(target) &&
          installed.transcript.sha256 === binding.transcript.sha256 && !relative(installed.cwd, binding.cwd)) {
        existingArchiveOwners++
        if (owner?.needsSupplier) unpinnedCombinations++
        return installed
      }
      if (owner) existingArchiveOwners++
      if (!owner?.cwd || relative(owner.cwd, binding.cwd)) return binding
      if (owner.needsSupplier && (!canonical || canonical.sha256 === binding.transcript.sha256)) {
        unpinnedCombinations++
        return { ...binding, owner: true as const, needsSupplier: true as const }
      }
      if (!canonical || owner.supplier !== canonical.supplier ||
          canonical.sha256 !== binding.transcript.sha256 || !runner.matchesCheckpointHome(target.ai, canonical.supplier ?? undefined, canonical.home)) {
        return binding
      }
      return { ...binding, owner: true as const, transcript: canonical }
    })
    const result = repo.bindLegacyPeerTaskThreads(sourceSha256, owned, data.apply)
    if (result.bound) broadcast({ type: 'catalog' })
    send(res, 200, { ...counts, existingArchiveOwners, archiveOwnerProofs, unpinnedCombinations, ...result })
    return true
  },
}
