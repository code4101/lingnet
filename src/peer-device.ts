import type { Harness } from './domain.ts'

export const peerRoles = { steward: '设备主体', secretary: '秘书管家' } as const
export type PeerRole = keyof typeof peerRoles

export const peerPermissions = { default: '默认', acceptEdits: '允许编辑', plan: '计划模式', bypassPermissions: '跳过所有审批' } as const
export type PeerPermission = keyof typeof peerPermissions

export interface PeerDeviceConfig {
  name: string
  endpoint: string
  deviceRole: string
  localContext: string
  responsibilities: string
  acceptTasks: boolean
  shareFiles: boolean
  shareRoots?: string[]
  notify: boolean
  runtime: Harness | ''
  model: string
  permission: PeerPermission
  workdir: string
  inboxDir: string
  idleSeconds: number | null
  role: PeerRole
  roleNotes: string
}

export interface PeerDeviceView {
  revision: number
  nodeId: string
  config: PeerDeviceConfig
  canShare: boolean
  defaultShareRoots?: string[]
  canNotify: boolean
  tokenRotationBlocked?: boolean
  runtimes: { id: Harness; models: string[]; defaultModel?: string; permissions: PeerPermission[] }[]
  permissionBlocked?: boolean
  status: 'disabled' | 'available' | 'degraded'
  platform: string
  startedAt: number
  defaultWorkdir?: string
  service?: PeerDeviceService
}

export interface PeerDeviceService {
  pid: number
  restartRequestedAt: number | null
  activeWork: number
}
