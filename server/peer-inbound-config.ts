import { harnesses, type Harness } from '../src/domain.ts'
import { checkPeerToken, strongPeerToken } from './peer-identity.ts'

export interface PeerInboundConfig {
  inboxAdmin: ReturnType<typeof checkPeerToken> | undefined
  enablePeerDirectory: boolean
  taskArchivePath: string | undefined
  exposeTaskArchive: boolean
}

/** 收件管理、通讯录与任务归档开关一次解析；宿主账号接管时收件管理改由宿主鉴权。 */
export function peerInboundConfig(env: NodeJS.ProcessEnv, presence: { node: boolean; hosted: boolean }): PeerInboundConfig {
  const inboxSecret = env.LINGNET_PEER_INBOX_ADMIN_TOKEN
  if (inboxSecret && (!strongPeerToken.test(inboxSecret) || inboxSecret === env.LINGNET_NODE_TOKEN)) {
    throw new Error('节点收件管理令牌至少 32 位且不能与节点令牌相同')
  }
  const inboxAdmin = inboxSecret && !presence.hosted ? checkPeerToken(inboxSecret) : undefined
  const enablePeerDirectory = env.LINGNET_PEER_DIRECTORY === '1'
  if (enablePeerDirectory && (!presence.node || (!presence.hosted && !inboxAdmin))) {
    throw new Error('节点通讯录需要节点身份和收件管理权限')
  }
  const taskArchivePath = env.LINGNET_PEER_TASK_ARCHIVE_DIR
  const exposeTaskArchive = env.LINGNET_PEER_TASK_ARCHIVE_V1 === '1'
  if (exposeTaskArchive && !taskArchivePath) throw new Error('节点协议任务历史需要配置已验封的归档目录')
  return { inboxAdmin, enablePeerDirectory, taskArchivePath, exposeTaskArchive }
}

export interface PeerTaskIntakeConfig {
  receivePeerTasks: boolean
  receiveHostedPeerTasks: boolean
  peerRuntimes: Harness[]
}

export interface PeerTaskIntakePresence {
  node: boolean
  hosted: boolean
  legacy: boolean
  memory: boolean
  /** 是否为持久工作区上的原生运行器；演示运行器不能接待节点任务。 */
  persistent: boolean
  available(ai: Harness): boolean
}

/**
 * 节点任务接待一次解析：默认关闭；启用后要求节点身份、持久工作区与可用原生运行器，
 * 宿主还须显式打开接待。运行时保持声明顺序并去重。
 */
export function peerTaskIntakeConfig(env: NodeJS.ProcessEnv, presence: PeerTaskIntakePresence): PeerTaskIntakeConfig {
  const receivePeerTasks = env.LINGNET_PEER_TASKS === '1'
  const receiveHostedPeerTasks = env.LINGNET_HOST_PEER_TASKS === '1'
  const configuredRuntimes = receivePeerTasks ? (env.LINGNET_PEER_TASK_RUNTIMES ?? 'codex').split(',').map(value => value.trim()) : []
  if (receivePeerTasks && (!presence.node || (presence.hosted && !receiveHostedPeerTasks) || presence.legacy || presence.memory ||
    !presence.persistent || configuredRuntimes.some(ai => !harnesses.includes(ai as Harness) || !presence.available(ai as Harness)))) {
    throw new Error('节点任务接待要求持久工作区、可用原生运行器，宿主须显式启用接待')
  }
  return { receivePeerTasks, receiveHostedPeerTasks, peerRuntimes: [...new Set(configuredRuntimes)] as Harness[] }
}
