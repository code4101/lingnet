export interface RunnerSettingsConfig {
  /** 宿主是否允许把工具审批交给本机界面；默认关闭，只有显式开关才启用。 */
  hostToolApprovals: boolean
  /** 传给 NativeRunner 的环境；非宿主模式保持原对象不变。 */
  settings: NodeJS.ProcessEnv
}

/**
 * 宿主账号接管时的运行器开关：强制关闭 Codex 工作区写入；除非显式开启宿主工具审批，
 * 否则降级 Claude/DSH 的审批能力。非宿主模式不做任何改写。
 */
export function runnerSettingsConfig(env: NodeJS.ProcessEnv, presence: { hosted: boolean }): RunnerSettingsConfig {
  const hostToolApprovals = presence.hosted && env.LINGNET_HOST_TOOL_APPROVALS === '1'
  const settings = presence.hosted ? { ...env,
    LINGNET_CODEX_WORKSPACE_WRITE: '0',
    ...(hostToolApprovals ? {} : { LINGNET_CLAUDE_APPROVALS: '0', LINGNET_DSH_APPROVALS: '0' }) }
    : env
  return { hostToolApprovals, settings }
}
