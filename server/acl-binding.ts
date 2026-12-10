import { createHash } from 'node:crypto'

export type KnownHostIssuer = 'codeyun' | 'codehub'
/** 宿主标识按配置校验；内置 CodeYun / CodeHub 保持原有默认。 */
export type HostIssuer = KnownHostIssuer | (string & {})
export type AclBinding = { issuer: HostIssuer; verifier: string; origin: string }

const issuerPattern = /^[a-z][a-z0-9-]{0,31}$/
const productionOrigins: Record<KnownHostIssuer, string> = {
  codeyun: 'https://code4101.com',
  codehub: 'https://data.code4101.com',
}

/** 读取宿主标识到生产 Origin 的映射；内置宿主可被环境变量覆盖，其他宿主须显式配置。 */
export function hostIssuerOrigins(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const origins: Record<string, string> = { ...productionOrigins }
  const raw = env.LINGNET_HOST_ISSUER_ORIGINS?.trim()
  if (!raw) return origins
  let value: unknown
  try { value = JSON.parse(raw) } catch {
    throw new Error('LINGNET_HOST_ISSUER_ORIGINS 须为宿主与生产 Origin 的 JSON 对象')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('LINGNET_HOST_ISSUER_ORIGINS 须为宿主与生产 Origin 的 JSON 对象')
  }
  for (const [issuer, origin] of Object.entries(value)) {
    if (!issuerPattern.test(issuer) || typeof origin !== 'string') throw new Error('宿主标识或生产 Origin 无效：' + issuer)
    let url: URL
    try { url = new URL(origin) } catch { throw new Error('宿主生产 Origin 须为精确 Origin：' + issuer) }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== origin ||
        url.username || url.password || url.search || url.hash) {
      throw new Error('宿主生产 Origin 须为精确 Origin：' + issuer)
    }
    origins[issuer] = origin
  }
  return origins
}

export function aclBinding(data: unknown, origins: Record<string, string> = hostIssuerOrigins()): AclBinding {
  const value = data as Partial<AclBinding> | undefined
  if (!value || typeof value.issuer !== 'string' || !issuerPattern.test(value.issuer) ||
    typeof value.verifier !== 'string' || typeof value.origin !== 'string') throw new Error('需要指定目标宿主、核验端口和预演 Origin')
  const production = Object.hasOwn(origins, value.issuer) ? origins[value.issuer] : undefined
  if (!production) throw new Error('目标宿主未配置生产 Origin')
  const origin = new URL(value.origin)
  const verifier = new URL(value.verifier)
  const loopback = (url: URL) => url.protocol === 'http:' && !!url.port && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if ((!loopback(origin) && origin.origin !== production) ||
    !loopback(verifier) || verifier.hostname === 'localhost' || origin.origin !== value.origin ||
    verifier.href !== value.verifier || verifier.pathname === '/' || verifier.search || verifier.hash || verifier.username || verifier.password) {
    throw new Error('权限候选要求回环核验地址和该宿主的精确 Origin')
  }
  return { issuer: value.issuer, verifier: verifier.href, origin: origin.origin }
}

export function aclMarker(binding: AclBinding) {
  return 'legacy-acl-rehearsal:' + createHash('sha256').update(JSON.stringify(aclBinding(binding))).digest('hex')
}
