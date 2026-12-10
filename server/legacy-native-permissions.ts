import { codexSandboxes, harnesses, type Harness } from '../src/domain.ts'

const legacyCliModes = {
  codex: ['danger-full-access'],
  'claude-code': ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
  dsh: ['danger-full-access'],
} as const

export type LegacyCliPermission = {
  [AI in Harness]: { ai: AI; mode: typeof legacyCliModes[AI][number] }
}[Harness]

export type HostedLegacyPermissions = Partial<Record<Harness, readonly string[]>>

export function legacyPermissionModes(ai: Harness): readonly string[] {
  return ai === 'codex' ? [...codexSandboxes, ...legacyCliModes.codex] : legacyCliModes[ai]
}
export function knownLegacyPermission(ai: Harness, mode: unknown): mode is string {
  return typeof mode === 'string' && legacyPermissionModes(ai).includes(mode)
}

export function hostedLegacyPermissions(raw?: string): HostedLegacyPermissions {
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('宿主旧版运行权限须按运行器配置')
  const result: HostedLegacyPermissions = {}
  for (const [ai, modes] of Object.entries(parsed)) {
    if (!harnesses.includes(ai as Harness) || !Array.isArray(modes)) throw new Error('宿主旧版运行权限配置无效')
    const harness = ai as Harness
    if (new Set(modes).size !== modes.length || modes.some(mode => !knownLegacyPermission(harness, mode))) {
      throw new Error('宿主旧版运行权限配置无效')
    }
    result[harness] = modes
  }
  return result
}

export function legacyCliPermission(ai: Harness, saved: unknown, confirmed: string | undefined): LegacyCliPermission {
  if (typeof saved !== 'string' || saved !== confirmed || !(legacyCliModes[ai] as readonly string[]).includes(saved)) {
    throw new Error('旧版运行权限未在隔离运行器中开放')
  }
  return { ai, mode: saved } as LegacyCliPermission
}
