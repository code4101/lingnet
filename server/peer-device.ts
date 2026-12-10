import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { harnesses, type Harness } from '../src/domain.ts'
import { peerPermissions, peerRoles, type PeerDeviceConfig, type PeerDeviceView, type PeerPermission, type PeerRole } from '../src/peer-device.ts'
import { peerEndpoint } from './peer-client.ts'
import type { PeerIdentity } from './peer-identity.ts'
import { strongPeerToken } from './peer-identity.ts'
import { receiveDirectory } from './peer-inbox-files.ts'
import { validModelId } from './runtime-model.ts'
import { ServiceError } from './service-error.ts'

type Stored = { config: PeerDeviceConfig; token?: string }
type CanConfigure = Pick<PeerDeviceView, 'canShare' | 'canNotify' | 'runtimes' | 'defaultWorkdir' | 'service' | 'tokenRotationBlocked' | 'defaultShareRoots'> & {
  resolveWorkdir?: (path: string) => string | undefined
  resolveShareRoots: (paths: string[]) => string[]
}
const initialStartedAt = Date.now() - process.uptime() * 1000

function object(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ServiceError(400, '设备配置格式无效')
  return input as Record<string, unknown>
}

function selectedRuntime(config: Pick<PeerDeviceConfig, 'runtime'>, runtimes: CanConfigure['runtimes']) {
  return config.runtime ? runtimes.find(item => item.id === config.runtime) : runtimes[0]
}

function normalized(config: unknown): PeerDeviceConfig {
  const values = object(config)
  const field = (key: keyof PeerDeviceConfig, limit: number) => {
    const value = values[key]
    if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw new ServiceError(400, '设备配置字段无效')
    return value
  }
  const toggle = (key: 'acceptTasks' | 'shareFiles' | 'notify') => {
    const value = values[key]
    if (typeof value !== 'boolean') throw new ServiceError(400, '设备开关值无效')
    return value
  }
  const shareRoots = values.shareRoots
  if (shareRoots !== undefined && (!Array.isArray(shareRoots) || shareRoots.length > 32 ||
      shareRoots.some(path => typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0')))) {
    throw new ServiceError(400, '共享目录配置无效')
  }
  const name = field('name', 120).trim()
  if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new ServiceError(400, '请填写有效的节点名称')
  let endpoint = field('endpoint', 1024).trim().replace(/\/$/, '')
  if (endpoint) {
    try {
      const url = new URL(endpoint)
      if (!/\/api\/(?:lingnet|device-agent)$/.test(url.pathname)) url.pathname = url.pathname.replace(/\/$/, '') + '/api/lingnet'
      endpoint = new URL('./', peerEndpoint(url.href)).href.replace(/\/$/, '')
    } catch { throw new ServiceError(400, '请输入有效的本机对外地址') }
  }
  const runtime = field('runtime', 60)
  if (runtime && !harnesses.includes(runtime as Harness)) throw new ServiceError(400, '节点接待运行器无效')
  const model = field('model', 160).trim()
  if (model && !validModelId(model)) throw new ServiceError(400, '节点接待模型无效')
  const permission = field('permission', 60)
  if (!Object.hasOwn(peerPermissions, permission)) throw new ServiceError(400, '节点运行权限无效')
  const role = field('role', 60)
  if (!Object.hasOwn(peerRoles, role)) throw new ServiceError(400, '节点角色无效')
  const idleSeconds = values.idleSeconds
  if (idleSeconds !== null && (typeof idleSeconds !== 'number' || !Number.isInteger(idleSeconds) || idleSeconds < 60 || idleSeconds > 7200)) {
    throw new ServiceError(400, '节点无输出超时须为 60 至 7200 秒')
  }
  return {
    name, endpoint, runtime: runtime as Harness | '', model, permission: permission as PeerPermission,
    deviceRole: field('deviceRole', 8192), localContext: field('localContext', 8192), responsibilities: field('responsibilities', 8192),
    acceptTasks: toggle('acceptTasks'), shareFiles: toggle('shareFiles'), shareRoots, notify: toggle('notify'),
    workdir: field('workdir', 4096).trim(), inboxDir: field('inboxDir', 4096).trim(),
    idleSeconds, role: role as PeerRole, roleNotes: field('roleNotes', 8192),
  }
}

/** Node credentials share the private peer database and stay outside workspace backups. */
export class PeerDevice {
  private readonly initial: Stored
  private readonly db: DatabaseSync
  private readonly node: PeerIdentity
  private current: Stored
  private revision = 0

  constructor(db: DatabaseSync, node: PeerIdentity, settings: NodeJS.ProcessEnv) {
    this.db = db
    this.node = node
    this.initial = { config: normalized({
      name: node.name, endpoint: settings.LINGNET_PEER_PUBLIC_URL ?? '', runtime: settings.LINGNET_PEER_DEFAULT_RUNTIME ?? '',
      model: settings.LINGNET_PEER_DEFAULT_MODEL ?? '', deviceRole: node.profile?.device_role ?? '',
      permission: settings.LINGNET_PEER_PERMISSION_MODE ?? 'default',
      localContext: node.profile?.local_context ?? '', responsibilities: node.profile?.responsibilities ?? '',
      acceptTasks: settings.LINGNET_PEER_RECEPTION_ENABLED !== '0', shareFiles: settings.LINGNET_PEER_SHARE_ENABLED !== '0',
      notify: settings.LINGNET_PEER_NOTIFY !== '0',
      workdir: settings.LINGNET_PEER_WORKDIR ?? '',
      inboxDir: settings.LINGNET_PEER_INBOX_DIR ?? '',
      idleSeconds: settings.LINGNET_PEER_IDLE_SECONDS === undefined ? null : Number(settings.LINGNET_PEER_IDLE_SECONDS),
      role: settings.LINGNET_PEER_ROLE ?? 'steward', roleNotes: settings.LINGNET_PEER_ROLE_NOTES ?? '',
    }) }
    this.current = this.initial
    this.refresh()
  }

  get config(): Readonly<PeerDeviceConfig> { return this.current.config }
  get endpoint() { return this.config.endpoint }
  get token() { return this.node.token() }

  view({ canShare, canNotify, runtimes, defaultWorkdir, service, tokenRotationBlocked, defaultShareRoots }: CanConfigure): PeerDeviceView {
    this.refresh()
    const selected = selectedRuntime(this.config, runtimes)
    const permissionBlocked = !!selected && !selected.permissions.includes(this.config.permission)
    return { canShare: this.config.shareRoots ? this.config.shareRoots.length > 0 : canShare, canNotify, runtimes, defaultWorkdir, service,
      tokenRotationBlocked, defaultShareRoots, nodeId: this.node.nodeId, revision: this.revision, config: this.current.config,
      permissionBlocked: permissionBlocked || undefined,
      status: !this.config.acceptTasks ? 'disabled' : selected && !permissionBlocked ? 'available' : 'degraded',
      platform: process.platform + ' ' + process.arch, startedAt: initialStartedAt }
  }

  save(value: unknown, available: CanConfigure) {
    const { expectedRevision, changes } = object(value)
    const patch = object(changes)
    this.refresh()
    if (expectedRevision !== this.revision) throw new ServiceError(409, '设备设置已更新，请刷新后修改')
    for (const key of Object.keys(patch)) {
      if (!Object.hasOwn(this.initial.config, key)) throw new ServiceError(400, '设备配置字段不可修改')
    }
    const config = normalized({ ...this.config, ...patch })
    if (Object.hasOwn(patch, 'shareRoots')) config.shareRoots = available.resolveShareRoots(config.shareRoots ?? [])
    const shareAvailable = config.shareRoots ? config.shareRoots.length > 0 : available.canShare
    if (Object.hasOwn(patch, 'shareFiles') && config.shareFiles && !shareAvailable) throw new ServiceError(409, '本机尚未设置共享目录')
    if (Object.hasOwn(patch, 'acceptTasks') && config.acceptTasks && !available.runtimes.length) throw new ServiceError(409, '本机尚未配置接待运行器')
    const selected = selectedRuntime(config, available.runtimes)
    if (Object.hasOwn(patch, 'runtime') || Object.hasOwn(patch, 'model')) {
      if ((config.runtime && !selected) || (config.model && !selected?.models.includes(config.model))) {
        throw new ServiceError(409, '所选接待运行器或模型不可用')
      }
    }
    if ((Object.hasOwn(patch, 'permission') || Object.hasOwn(patch, 'runtime') || patch.acceptTasks === true) &&
        !selected?.permissions.includes(config.permission)) throw new ServiceError(409, '所选权限未在接待运行器中开放')
    if (Object.hasOwn(patch, 'workdir') && config.workdir) {
      const actual = available.resolveWorkdir?.(config.workdir)
      if (!actual) throw new ServiceError(422, '请选择已开放的接待工作目录')
      config.workdir = actual
    }
    if (Object.hasOwn(patch, 'inboxDir') && config.inboxDir) config.inboxDir = receiveDirectory(config.inboxDir)
    this.persist(expectedRevision, { ...this.current, config })
    return this.view(available)
  }

  rotate(value: unknown, available: CanConfigure) {
    if (available.tokenRotationBlocked) throw new ServiceError(409, '旧节点协议仍在使用同一令牌')
    this.refresh()
    const { expectedRevision } = object(value)
    this.persist(expectedRevision, { ...this.current, token: 'ln_' + randomBytes(32).toString('base64url') })
    return this.view(available)
  }

  private refresh() {
    // A held roster stays byte-identical, so creating this table is deferred until a settings write.
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_settings'").get()) return
    const row = this.db.prepare('SELECT revision,value FROM device_settings WHERE node=?').get(this.node.nodeId)
    if (!row || row.revision === this.revision) return
    const data = object(JSON.parse(String(row.value)))
    const config = normalized({ ...this.initial.config, ...object(data.config) })
    if (data.token !== undefined && (typeof data.token !== 'string' || !strongPeerToken.test(data.token))) {
      throw new Error('已保存的节点令牌无效')
    }
    this.set(Number(row.revision), { config, token: data.token })
  }

  private set(revision: number, state: Stored) {
    this.revision = revision
    this.current = state
    this.node.name = state.config.name
    this.node.enabled = state.config.acceptTasks
    this.node.profile = { device_role: state.config.deviceRole,
      local_context: state.config.localContext, responsibilities: state.config.responsibilities }
    if (state.token) this.node.rotate(state.token)
  }

  private persist(expected: unknown, value: Stored) {
    if (expected !== this.revision) throw new ServiceError(409, '设备设置已更新，请刷新后修改')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS device_settings (node TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)')
      const changed = this.revision === 0
        ? this.db.prepare('INSERT INTO device_settings VALUES(?,?,?) ON CONFLICT(node) DO NOTHING').run(this.node.nodeId, 1, JSON.stringify(value))
        : this.db.prepare('UPDATE device_settings SET revision=revision+1,value=? WHERE node=? AND revision=?')
          .run(JSON.stringify(value), this.node.nodeId, this.revision)
      if (!changed.changes) throw new ServiceError(409, '设备设置已更新，请刷新后修改')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.set(this.revision + 1, value)
  }
}
