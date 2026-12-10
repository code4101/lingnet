import { aclBinding, hostIssuerOrigins, type AclBinding } from './acl-binding.ts'

/** 宿主接管、ACL 预演与写入演练的启动开关；校验顺序与错误文案与入口保持一致。 */
export interface HostModeConfig {
  hostedTakeover: boolean
  hostURL?: string
  hostOrigin?: string
  rehearsal?: AclBinding
}

export function hostModeConfig(env: NodeJS.ProcessEnv): HostModeConfig {
  const hostedTakeover = env.LINGNET_LEGACY_HOSTED_TAKEOVER === '1'
  const hostURL = env.LINGNET_HOST_VERIFY_URL
  const hostOrigin = env.LINGNET_HOST_ORIGIN || undefined
  const rehearsalIssuer = env.LINGNET_ACL_REHEARSAL_ISSUER
  const issuerOrigins = hostIssuerOrigins(env)
  const rehearsal = rehearsalIssuer ? aclBinding({ issuer: rehearsalIssuer, verifier: hostURL, origin: hostOrigin }, issuerOrigins) : undefined
  if (rehearsal && !hostedTakeover &&
      ((env.LINGNET_RECOVERY !== '1' && env.LINGNET_LEGACY_WRITE_REHEARSAL !== '1') || env.LINGNET_NATIVE === '1')) {
    throw new Error('权限候选须在隔离预演模式中打开')
  }
  if (env.LINGNET_LEGACY_WRITE_REHEARSAL === '1' &&
      (!rehearsal || env.LINGNET_RECOVERY === '1' || env.LINGNET_IN_MEMORY === '1' || env.LINGNET_LEGACY_URL || !env.LINGNET_DATA_DIR)) {
    throw new Error('写入演练要求独立的宿主权限候选目录')
  }
  if (hostedTakeover && (!rehearsal || env.LINGNET_NATIVE !== '1' || env.LINGNET_LEGACY_WRITE_REHEARSAL === '1' ||
      env.LINGNET_RECOVERY === '1' || env.LINGNET_IN_MEMORY === '1' || env.LINGNET_LEGACY_URL || !env.LINGNET_DATA_DIR)) {
    throw new Error('宿主原生接管要求独立的已封存工作区和匹配的宿主身份')
  }
  return { hostedTakeover, hostURL, hostOrigin, rehearsal }
}
