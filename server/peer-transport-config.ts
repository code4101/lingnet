import { peerIdentity, type PeerIdentity } from './peer-identity.ts'

export interface PeerTransportConfig {
  node: PeerIdentity | undefined
  inbox: boolean
  transfers: boolean
  splitTransport: boolean
  sharePaths?: string
  trashPaths?: string
  legacyTrashDir?: string
}

/** 节点身份与传输开关一次解析；隔离模式门控与校验顺序沿用入口原有语义。 */
export function peerTransportConfig(env: NodeJS.ProcessEnv, isolated: boolean): PeerTransportConfig {
  const node = peerIdentity(env)
  if (node && isolated) throw new Error('节点身份不能与旧版对照或恢复演练同时启用')
  const inbox = env.LINGNET_PEER_INBOX === '1'
  const transfers = env.LINGNET_PEER_FILES === '1'
  const splitTransport = env.LINGNET_PEER_SPLIT_TRANSPORT === '1'
  if ((inbox || transfers) && !node) throw new Error('节点收件需要启用节点身份')
  const sharePaths = env.LINGNET_PEER_SHARE_PATHS
  if (sharePaths && !node) throw new Error('共享文件需要启用节点身份')
  const trashPaths = env.LINGNET_PEER_TRASH_PATHS
  const legacyTrashDir = env.LINGNET_PEER_LEGACY_TRASH_DIR
  if (trashPaths && !node) throw new Error('节点回收站需要启用节点身份')
  if (legacyTrashDir && !trashPaths) throw new Error('旧回收站接入需要设置 LINGNET_PEER_TRASH_PATHS')
  return { node, inbox, transfers, splitTransport, sharePaths, trashPaths, legacyTrashDir }
}
