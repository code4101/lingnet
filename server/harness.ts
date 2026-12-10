import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { mkdtemp, mkdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { nativeAttachmentBatches, type AttachmentBytes } from '../src/attachments.ts'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { clearTimeout as clearTimer, setTimeout as startTimer } from 'node:timers'
import { setTimeout } from 'node:timers/promises'
import { codexSandboxes, harnesses, harnessLabel, type ChannelAvailability, type ChatMessage, type CodexSandbox, type ContextUsage, type Harness, type MessageUsage, type ModelEfforts, type RuntimeModels, type RuntimeSupplier, type ToolActivity } from '../src/domain.ts'
import { effortLevels, modelEfforts } from '../src/runtime-efforts.ts'
import { NativeActivity } from './native-activity.ts'
import { catalogContextWindow, requestContextUsage, tokenCount } from './request-usage.ts'
import { claudeIncompleteReply, codexLoginExpired, contextLost } from './native-recovery.ts'
import type { AgentActivity } from '../src/agents.ts'
import { combinationSupplier, configuredModels, effortUnavailable, modelUnavailable, quotaExhausted, quotaUnavailable, validEffort, validModelId } from './runtime-model.ts'
import { combinationRevision, policyRoutes, readCombinationStage, runtimeLabels, supplierDefinitions, validateCombinationPolicy } from './runtime-combination.ts'
import type { CombinationPolicy, CombinationSettings } from '../src/combination-settings.ts'
import { WorkDirectories } from './work-directories.ts'
import type { DshReferences } from './dsh-acp.ts'
import { discoverDshCatalog, dshEffortRules, observeDshModel, runDshTurn, type DshCatalogHost } from './runner-dsh.ts'
import { discoverCodex } from './codex-catalog.ts'
import { runCodexAppServer } from './codex-app-server.ts'
import type { GoalControl } from './codex-goal.ts'
import { ServiceError } from './service-error.ts'
import type { GoalAction } from '../src/goal.ts'
import { discoverClaude } from './claude-catalog.ts'
import { ClaudePermissions, claudeHostSettings } from './claude-permissions.ts'
import { claudeCliGap, claudeInstructionArgs, claudeTurnFlags, runClaudeTurn, UnsupportedPromptSuggestions } from './runner-claude.ts'
import { ClaudeSteering, claudeInput } from './claude-steering.ts'
import { waitForCliClose } from './catalog-process.ts'
import type { RequestToolApproval } from './tool-approvals.ts'
import type { TurnQuestionAnswers, TurnQuestionRequest } from '../src/domain.ts'
import { legacyCliPermission, type HostedLegacyPermissions, type LegacyCliPermission } from './legacy-native-permissions.ts'
import { restoreHostedThread, type HostedThreadBinding } from './legacy-hosted-threads.ts'
import { LegacySupplierFeed } from './legacy-supplier-feed.ts'
import { SupplierStore, resolveLocalSupplier } from './supplier-store.ts'
import type { LocalSupplier } from '../src/supplier-settings.ts'
import { SharedAgentFiles } from './shared-agent-files.ts'
import type { SideAnswer, SidePrompt } from './side-questions.ts'
import { codexGoal, runCodexSideTurn, type CodexProfile, type CodexRunnerHost } from './runner-codex.ts'

export interface RunInput {
  ai: Harness; prompt: string; files?: readonly AttachmentBytes[]; nativeId?: string; priorUsage?: MessageUsage; signal: AbortSignal
  localRef?: string
  handoffFiles?: readonly (readonly AttachmentBytes[])[]
  dshReferenceDirectory?: string
  dshReferences?: DshReferences
  idleTimeoutMs?: number
  developerInstructions?: string
  peerReception?: boolean
  model?: string | null; supplier?: string; effort?: string; cwd?: string
  sandbox?: CodexSandbox
  legacyPermissionMode?: string
  ownerNativePermission?: LegacyCliPermission
  codexWebAppServer?: boolean
  codexPlan?: boolean
  claudeSide?: boolean
  claudeHostTools?: boolean
  promptSuggestions?: boolean
  steerReady?(steer?: SteerTurn): void
  goalReady?(control?: GoalControl): void
  approve?: RequestToolApproval
  ask?(request: Omit<TurnQuestionRequest, 'id'>, signal: AbortSignal): Promise<TurnQuestionAnswers | null>
  delta(text: string): void; activity?(rows: ToolActivity[]): void; agents?(rows: AgentActivity[]): void
  /** 宿主用它核验当前进程确实是这一轮的原生子进程。 */
  pidReady?(pid: number): void
  outputThinking?(text: string): void
  outputTokens?(total: number): void
  contextUsage?(usage: ContextUsage | undefined): void
  catalogChanged?(): void
  checkpoint?(nativeId: string, accepted: boolean): void
  final?(answer: RunResult): void
}
export type SteerResult = 'accepted' | 'rejected' | 'unknown'
export type SteerTurn = (text: string, files: readonly AttachmentBytes[]) => Promise<SteerResult>
export interface RunResult { text: string; model: string; nativeId?: string; usage?: MessageUsage; reportedUsage?: MessageUsage; promptSuggestion?: string }
export interface Runner { run(input: RunInput): Promise<RunResult>; available(ai: Harness): boolean; models(ai: Harness, supplier?: string): RuntimeModels | undefined }

export class DemoRunner implements Runner {
  available() { return true }
  models(_ai: Harness, supplier?: string): RuntimeModels | undefined {
    return supplier ? undefined : { models: ['demo-standard', 'demo-fast'] }
  }
  async run({ ai, model, signal, delta }: RunInput) {
    const chunks = [`这条消息已按顺序交给 **${harnessLabel[ai]} 演示运行器**。\n\n`,
      '发件箱编号贯穿本地保存、提交和运行结果，可用于安全去重。']
    for (const text of chunks) { await setTimeout(340, undefined, { signal }); delta(text) }
    return { text: chunks.join(''), model: model ?? '演示回复' }
  }
}

export class LaunchError extends Error {}
export class ClaudeApiError extends Error {}
const promptSuggestionGrace = 8000

interface RunnerConfig { executable: string; home: string; env: NodeJS.ProcessEnv; declared: RuntimeModels; catalog: RuntimeModels
  legacyResource?: string; local?: LocalSupplier }
interface SupplierConfig { label: string; config: RunnerConfig }
// Sealed profiles and the first-generation picker use the account resource name, not a
// separate "runner default" supplier. Keep that identity when the feed omits its label.
const accountLabels: Record<string, string> = {
  'account:codex': 'ChatGPT 账号', 'account:claude-code': 'Claude 订阅账号',
}

/** 宿主供应快照里的忙闲档位只做展示；字段不合法时跳过，不影响供应本身。 */
function channelAvailability(value: unknown): ChannelAvailability | undefined {
  const row = value as { phase?: unknown; phase_label?: unknown; phase_title?: unknown } | null
  if (!row || (row.phase !== 'peak' && row.phase !== 'offpeak') ||
    typeof row.phase_label !== 'string' || !row.phase_label || row.phase_label.length > 32 ||
    typeof row.phase_title !== 'string' || row.phase_title.length > 512) return undefined
  return { phase: row.phase, phase_label: row.phase_label, phase_title: row.phase_title }
}

const canonicalPath = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
const nativeHomes = { codex: 'CODEX_HOME', 'claude-code': 'CLAUDE_CONFIG_DIR', dsh: 'DSH_HOME' } as const
const proxyVariables = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const

// Keep provider credentials and host-agent settings out of the child unless
// explicitly scoped to this adapter. Preserve the OS settings needed to launch it.
const runtimeVariables = new Set('path pathext systemroot windir comspec temp tmp home userprofile appdata localappdata programdata programfiles programw6432 username lang lc_all'.split(' '))

function childEnvironment(settings: NodeJS.ProcessEnv, label: string) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => runtimeVariables.has(name.toLowerCase())))
  const prefix = `LINGNET_${label}_ENV_`
  for (const [name, value] of Object.entries(settings)) {
    if (name.startsWith(prefix) && value !== undefined) env[name.slice(prefix.length)] = value
  }
  return env
}

function managedDirectory(path: string) {
  if (existsSync(path) && canonicalPath(realpathSync(path)) !== canonicalPath(path)) throw new Error('宿主供应目录已被重定向')
  mkdirSync(path, { recursive: true })
  if (canonicalPath(realpathSync(path)) !== canonicalPath(path)) throw new Error('宿主供应目录已被重定向')
}

/** Each harness uses its own explicit executable and authorization directory. */
export class NativeRunner implements Runner {
  readonly managedCombinations: boolean
  readonly codexSandboxes: readonly CodexSandbox[]
  readonly peerWorkspaceWrite: boolean
  readonly toolApprovals: Readonly<Partial<Record<Harness, boolean>>>
  readonly directories: WorkDirectories
  private codexSteering: boolean
  private claudeSteering: boolean
  private configs: Partial<Record<Harness, RunnerConfig>> = {}
  private profiles: Partial<Record<Harness, Map<string, SupplierConfig>>> = {}
  private combinations: Partial<Record<Harness, Map<string, (string | null)[]>>> = {}
  private combinationDefaults: Partial<Record<Harness, string>> = {}
  private discoveries = new Map<RunnerConfig, Promise<void>>()
  private readonly legacyPermission?: LegacyCliPermission
  private readonly hostedLegacyPermissions: HostedLegacyPermissions
  private readonly legacySuppliers?: LegacySupplierFeed
  private readonly sharedAgentFiles?: SharedAgentFiles
  private readonly managedSupplierHome?: string
  private managedProfiles: Partial<Record<Harness, Map<string, SupplierConfig>>> = {}
  private localProfiles: Partial<Record<Harness, Map<string, SupplierConfig>>> = {}
  private readonly settings: NodeJS.ProcessEnv
  readonly supplierStore: SupplierStore
  private primaryLabels: Partial<Record<Harness, string>> = {}
  private unavailableProfiles = new Set<RunnerConfig>()
  private availabilityByResource = new Map<string, ChannelAvailability>()
  private managedRefresh?: Promise<Harness[]>
  private managedRefreshedAt = 0
  private unsupportedPromptSuggestions = new Set<string>()
  constructor(root: string, settings: NodeJS.ProcessEnv = process.env, legacyPermission?: LegacyCliPermission,
    hostedLegacyPermissions: HostedLegacyPermissions = {}) {
    this.legacyPermission = legacyPermission
    this.hostedLegacyPermissions = hostedLegacyPermissions
    this.settings = settings
    this.supplierStore = new SupplierStore(root)
    if (settings.LINGNET_SHARED_AGENT_HOME) this.sharedAgentFiles = new SharedAgentFiles(settings.LINGNET_SHARED_AGENT_HOME)
    const supplierUrl = settings.LINGNET_LEGACY_SUPPLIER_URL
    const supplierToken = settings.LINGNET_LEGACY_SUPPLIER_TOKEN
    if (supplierUrl || supplierToken) this.legacySuppliers = new LegacySupplierFeed(supplierUrl ?? '', supplierToken ?? '')
    this.managedCombinations = settings.LINGNET_MANAGED_SUPPLIERS === '1'
    if (this.managedCombinations && !this.legacySuppliers) throw new Error('共享组合需要宿主供应接口')
    const managedHome = settings.LINGNET_MANAGED_SUPPLIER_HOME
    if (this.managedCombinations && managedHome) {
      if (!isAbsolute(managedHome)) throw new Error('宿主供应需要绝对配置目录')
      const actual = resolve(managedHome)
      managedDirectory(actual)
      this.managedSupplierHome = actual
    }
    this.codexSteering = settings.LINGNET_CODEX_STEERING === '1'
    this.claudeSteering = settings.LINGNET_CLAUDE_STEERING === '1'
    const staged = settings.LINGNET_COMBINATION_FILE ? readCombinationStage(settings.LINGNET_COMBINATION_FILE) : undefined
    this.codexSandboxes = settings.LINGNET_CODEX_WORKSPACE_WRITE === '1' ? codexSandboxes : ['read-only']
    this.peerWorkspaceWrite = settings.LINGNET_PEER_CODEX_WORKSPACE_WRITE === '1'
    this.toolApprovals = {
      codex: settings.LINGNET_CODEX_APPROVALS === '1',
      'claude-code': settings.LINGNET_CLAUDE_APPROVALS === '1',
      dsh: settings.LINGNET_DSH_APPROVALS === '1',
    }
    this.directories = new WorkDirectories(root, settings)
    for (const [ai, variable, defaultDirectory] of [
      ['codex', 'CODEX_HOME', '.codex'], ['claude-code', 'CLAUDE_CONFIG_DIR', '.claude'],
      ['dsh', 'DSH_HOME', '.dsh'],
    ] as const) {
      const label = runtimeLabels[ai]
      const executable = settings[`LINGNET_${label}_EXECUTABLE`]
      const home = settings[`LINGNET_${label}_HOME`]
      const policy = staged?.policies[ai]
      if (policy && (!executable || !home)) throw new Error(`${label} 组合候选缺少已配置的运行器`)
      if (!executable && !home) continue
      const definitions = supplierDefinitions(settings[`LINGNET_${label}_SUPPLIERS`])
      if (!executable || !isAbsolute(executable) || !existsSync(executable)) {
        throw new Error(`${label} 需要明确的可执行文件与独立配置目录`)
      }
      if (/\.(ps1|cmd|bat)$/i.test(executable)) throw new Error(`${label} 请选择实际可执行文件或 JavaScript 入口`)
      const original = [join(homedir(), defaultDirectory), process.env[variable], settings[variable]]
      const claimed = new Set(original.flatMap(path => path && existsSync(path) ? [canonicalPath(realpathSync(path))] : []))
      const config = (key: string, path?: string): RunnerConfig => {
        if (!path || !isAbsolute(path)) throw new Error(`${key} 需要绝对配置目录`)
        mkdirSync(path, { recursive: true })
        const actual = realpathSync(path)
        if (claimed.has(canonicalPath(actual))) throw new Error(`${key} 预览须使用独立配置目录`)
        claimed.add(canonicalPath(actual))
        const prefix = `LINGNET_${key}_`
        const catalog = configuredModels(settings[prefix + 'MODEL'], settings[prefix + 'MODELS'],
          settings[prefix + 'EFFORTS'], settings[prefix + 'MODEL_EFFORTS'])
        const legacyResource = settings[prefix + 'LEGACY_RESOURCE']
        if (legacyResource && (!this.legacySuppliers || !catalog.models.length)) throw new Error(`${key} 缺少宿主供应接口或模型目录`)
        return { executable, home: actual, env: { ...childEnvironment(settings, key), [variable]: actual }, declared: catalog, catalog, legacyResource }
      }
      this.configs[ai] = config(label, home)
      // The sealed first-generation profile names the primary channel (e.g. "ChatGPT 账号").
      // Keep that name instead of inventing a separate "runner default" supplier row.
      const configuredLabel = settings[`LINGNET_${label}_LABEL`]
      const primaryLabel = configuredLabel === undefined ? accountLabels[this.configs[ai]!.legacyResource ?? ''] : configuredLabel.trim()
      if (primaryLabel !== undefined && (!primaryLabel || primaryLabel.length > 80 || /[\u0000-\u001f\u007f]/.test(primaryLabel)))
        throw new Error(`${label} 的主供应名称无效`)
      if (primaryLabel) this.primaryLabels[ai] = primaryLabel
      this.profiles[ai] = new Map(definitions.map(({ id, label: title }) => {
        const key = `${label}_SUPPLIER_${id.toUpperCase()}`
        return [id, { label: title, config: config(key, settings[`LINGNET_${key}_HOME`]) }]
      }))
      const configured = settings[`LINGNET_${label}_COMBINATION`]
      if (configured && policy) throw new Error(`${label} 组合候选和环境路由不能同时启用`)
      if (configured || policy) {
        const routes = policyRoutes(policy?.routes ?? JSON.parse(configured!), label,
          id => this.config(ai, id === 'default' ? undefined : id)?.catalog)
        this.combinations[ai] = new Map([...routes].map(([model, ids]) => [model, ids.map(id => id === 'default' ? null : id)]))
        if (policy) this.combinationDefaults[ai] = policy.model
      }
    }
    this.reloadLocalSuppliers()
    if (!Object.keys(this.configs).length) throw new Error('未配置任何独立 harness')
  }
  /** 本机供应文件是唯一来源；页面修改后立即重建可选列表，正在执行的一轮继续使用原配置。 */
  reloadLocalSuppliers() {
    const profiles: Partial<Record<Harness, Map<string, SupplierConfig>>> = {}
    for (const supplier of this.supplierStore.read().suppliers) {
      const base = this.configs[supplier.harness]
      if (!base || supplier.id === 'default' || this.profiles[supplier.harness]?.has(supplier.id)) continue
      const label = runtimeLabels[supplier.harness]
      const account = supplier.provider === 'account'
      const home = account ? base.home : this.supplierStore.home(supplier.harness, supplier.id)
      if (!account) managedDirectory(home)
      const proxy = Object.fromEntries(proxyVariables.flatMap(key => base.env[key] === undefined ? [] : [[key, base.env[key]]]))
      const env: NodeJS.ProcessEnv = account ? { ...base.env }
        : { ...childEnvironment(this.settings, label), ...proxy, [nativeHomes[supplier.harness]]: home }
      // 一次写入静态凭据，目标、旁问和目录探测等不经过逐轮解析的路径也能使用本机供应。
      if (!account) Object.assign(env, resolveLocalSupplier(supplier, supplier.defaultModel).env)
      const declared: RuntimeModels = { models: [...supplier.models], defaultModel: supplier.defaultModel,
        ...(supplier.efforts?.length ? { efforts: [...supplier.efforts] } : {}) }
      const entries = profiles[supplier.harness] ??= new Map()
      entries.set(supplier.id, { label: supplier.label,
        config: { executable: base.executable, home, env, declared, catalog: declared, local: supplier } })
    }
    this.localProfiles = profiles
  }
  available(ai: Harness) { return !!this.configs[ai] }
  goal(thread: { nativeId: string; supplier?: string }, action: GoalAction | undefined, signal: AbortSignal) {
    return codexGoal(this.codexHost(), thread, action, signal)
  }
  async runSide(thread: { nativeId: string; supplier?: string }, cwd: string | undefined, model: string | undefined,
    effort: string | undefined, next: () => Promise<SidePrompt | undefined>, report: (answer: SideAnswer) => void, signal: AbortSignal) {
    await runCodexSideTurn(this.codexHost(), thread, cwd, model, effort, next, report, signal)
  }
  private codexHost(): CodexRunnerHost {
    return {
      profile: supplier => this.config('codex', supplier),
      unavailable: supplier => {
        const config = this.config('codex', supplier)
        return !!config && this.unavailableProfiles.has(config)
      },
      resolve: async (profile: CodexProfile, model: string | undefined, signal: AbortSignal) => {
        if (profile.local) return resolveLocalSupplier(profile.local, model ?? profile.catalog.defaultModel ?? '', signal)
        if (!profile.legacyResource) return undefined
        if (!model) throw new LaunchError('model unavailable: 宿主供应要求明确模型')
        return this.legacySuppliers!.resolve('codex', profile.legacyResource, model, signal)
      },
      cwd: cwd => this.directories.forRun(cwd),
    }
  }
  supportsLiveSteering(ai: Harness, codexAppServer: boolean) {
    return ai === 'codex' ? codexAppServer || this.codexSteering : ai === 'claude-code' && this.claudeSteering
  }
  authorizationDirectories() {
    return [...Object.values(this.configs).map(config => config.home),
      ...Object.values(this.profiles).flatMap(profiles => [...profiles.values()].map(supplier => supplier.config.home)),
      ...Object.values(this.localProfiles).flatMap(profiles => [...profiles.values()].map(supplier => supplier.config.home)),
      ...(this.managedSupplierHome ? [this.managedSupplierHome] : [])]
  }
  private config(ai: Harness, supplier?: string) {
    return supplier ? (this.profiles[ai]?.get(supplier) ?? this.localProfiles[ai]?.get(supplier) ??
      this.managedProfiles[ai]?.get(supplier))?.config : this.configs[ai]
  }
  legacyResource(ai: Harness, supplier: string | null) {
    return this.config(ai, supplier ?? undefined)?.legacyResource
  }

  supplierForLegacyResource(ai: Harness, resource: string): string | null | undefined {
    const matches = this.physicalSuppliers(ai).filter(({ id }) => this.legacyResource(ai, id) === resource)
    return matches.length === 1 ? matches[0]!.id : undefined
  }
  matchesCheckpointHome(ai: Harness, supplier: string | undefined, home: string) {
    const configured = this.config(ai, supplier)?.home
    return !!configured && canonicalPath(home) === canonicalPath(configured)
  }
  defaultCheckpointHome(ai: Harness) { return this.configs[ai]?.home }
  activityHome(ai: Harness, supplier?: string) { return this.config(ai, supplier)?.home }
  restoreHostedThread(binding: HostedThreadBinding, signal: AbortSignal) {
    const { ai } = binding.target
    const config = this.config(ai, binding.supplier ?? undefined)
    if (!config || !this.matchesCheckpointHome(ai, binding.supplier ?? undefined, binding.home)) {
      throw new LaunchError('workspace routing: ' + harnessLabel[ai] + ' 历史线程目录暂不可用')
    }
    return restoreHostedThread(binding, config.executable, config.env, signal)
  }
  restoreRecoveredClaudeThread(binding: HostedThreadBinding, supplier: string | undefined, signal: AbortSignal) {
    const config = this.config('claude-code', supplier)
    if (binding.target.ai !== 'claude-code' || !config) throw new LaunchError('workspace routing: Claude Code 历史线程目录暂不可用')
    const source = binding.source ?? { home: binding.home, rollout: binding.rollout }
    return this.restoreHostedThread({ ...binding, source, home: config.home, supplier: supplier ?? null }, signal)
  }
  validateCombination(ai: Harness, value: unknown, validateCatalog = true) {
    return validateCombinationPolicy(value, ai, validateCatalog ? id => this.config(ai, id === 'default' ? undefined : id)?.catalog : undefined)
  }
  applyCombination(ai: Harness, policy: CombinationPolicy) {
    this.combinations[ai] = new Map(Object.entries(policy.routes).map(([model, ids]) =>
      [model, ids.map(id => id === 'default' ? null : id)]))
    this.combinationDefaults[ai] = policy.model
  }
  /** 页面轮询只需要忙闲档位；同一份宿主快照最多每分钟补读一次。 */
  refreshManagedSuppliersIfStale(signal: AbortSignal, freshMs = 60_000) {
    if (!this.managedCombinations || !this.legacySuppliers) return Promise.resolve<Harness[]>([])
    if (this.managedRefresh) return this.managedRefresh
    return Date.now() - this.managedRefreshedAt < freshMs ? Promise.resolve<Harness[]>([]) : this.refreshManagedCombinations(signal)
  }
  refreshManagedCombinations(signal: AbortSignal): Promise<Harness[]> {
    if (!this.managedCombinations || !this.legacySuppliers) return Promise.resolve([])
    // 组合与供应列表可能同时被派发和页面轮询读取，合并成同一轮快照，避免交错改写。
    if (this.managedRefresh) return this.managedRefresh
    const run = this.readManagedCombinations(signal)
    this.managedRefresh = run
    void run.then(() => {}, () => {}).finally(() => {
      this.managedRefreshedAt = Date.now()
      if (this.managedRefresh === run) this.managedRefresh = undefined
    })
    return run
  }
  private async readManagedCombinations(signal: AbortSignal): Promise<Harness[]> {
    const raw = await this.legacySuppliers!.policies(signal) as Record<string, unknown> | null
    this.availabilityByResource = this.readSupplierAvailability(raw)
    const dynamic = this.managedSupplierHome ? this.readManagedProfiles(raw) : this.managedProfiles
    const policies = this.managedSupplierHome ? raw?.policies as Record<string, unknown> | null : raw
    const advertised = this.managedSupplierHome ? raw?.suppliers as Partial<Record<Harness, Record<string, unknown>>> : undefined
    const next = new Map<Harness, CombinationPolicy>()
    const unavailable = new Set<RunnerConfig>()
    const changed = new Set<Harness>()
    const modelsByProfile = new Map<RunnerConfig, Set<string>>()
    for (const ai of harnesses) {
      const profiles = new Map<string, { id: string; config: RunnerConfig }>()
      const add = (id: string, config: RunnerConfig | undefined) => {
        if (!config?.legacyResource) return
        profiles.set(config.legacyResource, { id, config })
        modelsByProfile.set(config, new Set(config.declared.models))
      }
      add('default', this.configs[ai])
      for (const [id, supplier] of this.profiles[ai] ?? []) add(id, supplier.config)
      for (const [id, supplier] of dynamic[ai] ?? []) add(id, supplier.config)
      if (!profiles.size) continue
      const enabled = advertised?.[ai]
      for (const [resource, { config }] of profiles) {
        const absent = !!enabled && !resource.startsWith('account:') && !Object.hasOwn(enabled, resource)
        if (absent) unavailable.add(config)
        if (absent !== this.unavailableProfiles.has(config)) changed.add(ai)
      }
      const policy = policies?.[ai] as { model?: unknown; routes?: unknown } | null | undefined
      if (!policy || !(policy.model === '' || validModelId(policy.model)) || !policy.routes ||
        typeof policy.routes !== 'object' || Array.isArray(policy.routes)) throw new Error('宿主组合快照不完整')
      const routes: [string, string[]][] = []
      const entries = Object.entries(policy.routes)
      if (entries.length > 2100) throw new Error('宿主组合模型过多')
      for (const [model, ids] of entries) {
        if (!validModelId(model) || !Array.isArray(ids) || !ids.length || ids.length > 21 || new Set(ids).size !== ids.length ||
          ids.some(id => typeof id !== 'string' || !id || id.length > 160)) throw new Error('宿主组合供应快照无效')
        const mapped = ids.map(id => profiles.get(id))
        // A new resource needs a native binding. Keep this model pending until its full route is available.
        if (mapped.every((row): row is NonNullable<typeof row> => row !== undefined && !unavailable.has(row.config))) {
          for (const row of mapped) modelsByProfile.get(row.config)!.add(model)
          routes.push([model, mapped.map(row => row.id)])
        }
      }
      const translated = Object.fromEntries(routes)
      const model = Object.hasOwn(translated, policy.model) ? policy.model : ''
      const staged = this.validateCombination(ai, { model, routes: translated }, false)
      if (combinationRevision(staged) !== this.combinationSettings(ai).revision) next.set(ai, staged)
    }
    signal.throwIfAborted()
    for (const ai of next.keys()) changed.add(ai)
    for (const ai of harnesses) {
      const from = [...(this.managedProfiles[ai] ?? [])].map(([id, row]) => [id, row.label, row.config.catalog.models])
      const to = [...(dynamic[ai] ?? [])].map(([id, row]) => [id, row.label, [...(modelsByProfile.get(row.config) ?? [])]])
      if (JSON.stringify(from) !== JSON.stringify(to)) changed.add(ai)
    }
    for (const [config, models] of modelsByProfile) config.catalog = { ...config.catalog, models: [...models] }
    this.managedProfiles = dynamic
    this.unavailableProfiles = unavailable
    for (const [ai, policy] of next) this.applyCombination(ai, policy)
    return [...changed]
  }

  /** 宿主把忙闲档位挂在资源上；静态与动态供应都按原资源编号复用同一份状态。 */
  private readSupplierAvailability(snapshot: Record<string, unknown> | null) {
    const rows = snapshot?.suppliers as Partial<Record<Harness, Record<string, unknown>>> | undefined
    const result = new Map<string, ChannelAvailability>()
    for (const entries of Object.values(rows ?? {})) {
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
      for (const [resource, row] of Object.entries(entries)) {
        const availability = channelAvailability((row as { availability?: unknown } | null)?.availability)
        if (availability) result.set(resource, availability)
      }
    }
    return result
  }
  private readManagedProfiles(snapshot: Record<string, unknown> | null) {
    const policies = snapshot?.policies as Partial<Record<Harness, { routes?: Record<string, unknown> }>> | undefined
    const resources = snapshot?.suppliers as Partial<Record<Harness, Record<string, unknown>>> | undefined
    if (!policies || !resources) throw new Error('宿主供应目录不完整')
    const result: typeof this.managedProfiles = {}
    for (const ai of harnesses) {
      const base = this.configs[ai]
      const routes = policies[ai]?.routes
      if (!base || !routes) continue
      const rows = resources[ai]
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('宿主供应列表无效')
      const routed = new Map<string, string[]>()
      for (const [model, ids] of Object.entries(routes)) {
        if (!validModelId(model) || !Array.isArray(ids)) throw new Error('宿主组合供应快照无效')
        for (const id of ids) {
          if (typeof id !== 'string') throw new Error('宿主供应编号无效')
          if (!routed.has(id)) routed.set(id, [])
          routed.get(id)!.push(model)
        }
      }
      const staticProfiles = this.profiles[ai]
      const configured = new Set([base.legacyResource, ...[...(staticProfiles?.values() ?? [])].map(row => row.config.legacyResource)])
      const discovered = new Map<string, SupplierConfig>()
      for (const [resource, value] of Object.entries(rows)) {
        if (!resource || resource.length > 160 || /[\u0000-\u001f\u007f]/.test(resource) || resource.startsWith('account:') ||
          resource.startsWith('builtin:') || configured.has(resource)) continue
        const id = 'legacy_' + createHash('sha256').update(resource).digest('hex').slice(0, 12)
        const parent = join(this.managedSupplierHome!, runtimeLabels[ai].toLowerCase())
        const folder = join(parent, id)
        if (!routed.has(resource) && !existsSync(folder)) continue
        const row = value as { label?: unknown; models?: unknown } | null
        if (staticProfiles?.has(id) || discovered.has(id) || !row || typeof row.label !== 'string' || !row.label.trim() ||
          row.label.length > 80 || !Array.isArray(row.models) || row.models.length > 2100 || !row.models.every(validModelId)) {
          throw new Error('宿主新增供应目录无效')
        }
        const models = [...new Set([...(routed.get(resource) ?? []), ...row.models])]
        if (!models.length) continue
        managedDirectory(parent)
        managedDirectory(folder)
        const proxy = Object.fromEntries(proxyVariables.flatMap(key => base.env[key] === undefined ? [] : [[key, base.env[key]]]))
        const env = { ...childEnvironment({}, runtimeLabels[ai]), ...proxy, [nativeHomes[ai]]: folder }
        const declared = { models, defaultModel: models[0], efforts: base.declared.efforts }
        const existing = this.managedProfiles[ai]?.get(id)
        if (existing?.label === row.label && JSON.stringify(existing.config.declared.models) === JSON.stringify(models)) {
          discovered.set(id, existing)
          continue
        }
        const previous = existing?.config.catalog.modelEfforts
        discovered.set(id, { label: row.label, config: { executable: base.executable, home: folder, env, declared,
          catalog: { ...declared, modelEfforts: previous }, legacyResource: resource } })
      }
      result[ai] = discovered
    }
    return result
  }
  combinationSettings(ai: Harness): CombinationSettings {
    const routes = Object.fromEntries([...(this.combinations[ai] ?? [])].map(([model, ids]) =>
      [model, ids.map(id => id ?? 'default')]))
    const policy = { model: this.combinationDefaults[ai] ?? this.models(ai, combinationSupplier)?.defaultModel ?? '', routes }
    return { revision: combinationRevision(policy), policy, suppliers: this.visibleSuppliers(ai) }
  }
  combinationChannels(ai: Harness, model: string, effort?: string) {
    return (this.combinations[ai]?.get(model) ?? []).filter(id => {
      const catalog = this.models(ai, id ?? undefined)
      return catalog?.models.includes(model) && (!effort || effortLevels(catalog, model).includes(effort))
    })
  }
  models(ai: Harness, supplier?: string): RuntimeModels | undefined {
    if (supplier !== combinationSupplier) {
      const config = this.config(ai, supplier)
      return config && !this.unavailableProfiles.has(config) ? config.catalog : undefined
    }
    const routes = this.combinations[ai]
    if (!routes?.size) return
    const models = [...routes.keys()].filter(model => this.combinationChannels(ai, model).length)
    if (!models.length) return
    const primary = this.configs[ai]?.catalog.defaultModel
    const pinned = this.combinationDefaults[ai]
    const defaultModel = pinned !== undefined ? models.includes(pinned) ? pinned : undefined
      : primary && models.includes(primary) ? primary : models[0]
    return { models, defaultModel,
      modelEfforts: Object.fromEntries(models.map(model => [model, { efforts: [...new Set(
        this.combinationChannels(ai, model).flatMap(id => effortLevels(this.config(ai, id ?? undefined)?.catalog, model) ?? []),
      )] }])) }
  }
  private physicalSuppliers(ai: Harness): RuntimeSupplier[] {
    const primary = this.configs[ai]
    const others = [...(this.profiles[ai] ?? []), ...(this.localProfiles[ai] ?? []), ...(this.managedProfiles[ai] ?? [])]
    if (!primary) return []
    const entries = [[null, { label: this.primaryLabels[ai] ?? '', config: primary }] as const, ...others]
    return entries.map(([id, { label, config }]) => ({ id, label, catalog: config.catalog,
      unavailable: this.unavailableProfiles.has(config) || undefined,
      availability: config.legacyResource ? this.availabilityByResource.get(config.legacyResource) : undefined }))
  }
  suppliers(ai: Harness): RuntimeSupplier[] {
    const combination = this.models(ai, combinationSupplier)
    const suppliers = this.visibleSuppliers(ai)
    // The first-generation picker lists the combination channel first.
    if (combination) suppliers.unshift({ id: combinationSupplier, label: '组合供应', catalog: combination })
    // A lone primary account is the implicit default, so it needs no picker. Any real
    // channel must stay visible even when it is the only choice.
    const onlyPrimary = suppliers.length === 1 && suppliers[0]!.id === null && !suppliers[0]!.unavailable
    return onlyPrimary ? [] : suppliers
  }

  /** Only channels the first-generation picker listed: real resources, plus the primary when sealed with its name. */
  private visibleSuppliers(ai: Harness): RuntimeSupplier[] {
    const suppliers = this.physicalSuppliers(ai)
    return this.primaryLabels[ai] ? suppliers : suppliers.filter(supplier => supplier.id !== null)
  }
  discoverCodexModels(signal: AbortSignal, changed?: () => void): Promise<void> {
    return this.refreshModels('codex', undefined, signal, changed)
  }
  discoverClaudeModels(signal: AbortSignal, changed?: () => void): Promise<void> {
    return this.refreshModels('claude-code', undefined, signal, changed)
  }
  discoverDshModels(signal: AbortSignal, changed?: () => void) {
    return this.refreshModels('dsh', undefined, signal, changed)
  }
  refreshModels(ai: Harness, supplier: string | undefined, signal: AbortSignal, changed?: () => void): Promise<void> {
    if (supplier === combinationSupplier) {
      const ids = new Set([...(this.combinations[ai]?.values() ?? [])].flat())
      return (async () => {
        for (const id of ids) {
          if (signal.aborted) return
          await this.refreshModels(ai, id ?? undefined, signal, changed)
        }
      })()
    }
    const config = this.config(ai, supplier)
    if (!config?.declared.models.length || config.legacyResource || config.local) return Promise.resolve()
    const active = this.discoveries.get(config)
    if (active) return active
    const probe = ai === 'codex' ? discoverCodex : discoverClaude
    const discover = async () => {
      // ACP starts a CLI, opens a session and probes configured models serially.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(ai === 'dsh' ? 30_000 : 15_000)])
      if (ai === 'dsh') {
        await discoverDshCatalog({ ...this.dshCatalog(config, changed), executable: config.executable,
          cwd: this.directories.forRun(), env: config.env }, deadline)
        return
      }
      const reported = await probe(config.executable, config.home, config.env, config.declared.models, deadline)
      const previous = config.catalog.modelEfforts ?? {}
      const next = { ...previous }
      for (const [model, capability] of reported) next[model] = this.limitEffort(config, model, capability)
      if (JSON.stringify(previous) === JSON.stringify(next)) return
      config.catalog = { ...config.catalog, modelEfforts: next }
      changed?.()
    }
    const pending = discover().finally(() => { this.discoveries.delete(config) })
    this.discoveries.set(config, pending)
    return pending
  }
  private limitEffort(config: RunnerConfig, model: string, reported: ModelEfforts): ModelEfforts {
    const limit = modelEfforts(config.declared, model)?.efforts ?? config.declared.efforts
    const efforts = reported.efforts.filter(effort => !limit || limit.includes(effort))
    const preferred = reported.defaultEffort
    return { efforts, ...(preferred && efforts.includes(preferred) ? { defaultEffort: preferred } : {}) }
  }
  private dshCatalog(config: RunnerConfig, changed?: () => void): DshCatalogHost {
    return { declared: config.declared, catalog: () => config.catalog,
      limit: (model, reported) => this.limitEffort(config, model, reported),
      replaced: catalog => { config.catalog = catalog }, changed }
  }
  hostedLegacyPolicy(ai: Harness, mode: string): { sandbox?: CodexSandbox; direct?: LegacyCliPermission } {
    if (ai === 'codex' && mode === 'read-only') return { sandbox: mode }
    if (!this.hostedLegacyPermissions[ai]?.includes(mode)) throw new LaunchError('workspace permission: 旧版会话权限未在接管运行器中开放')
    if (ai === 'codex' && mode === 'workspace-write') return { sandbox: mode }
    return { direct: legacyCliPermission(ai, mode, mode) }
  }

  async verifyNativeOwner(id: string, signal: AbortSignal) {
    if (!this.legacySuppliers) return true
    try { return await this.legacySuppliers.nativeOwner(id, signal) }
    catch { signal.throwIfAborted(); return false }
  }

  applyCachedPrices(messages: ChatMessage[]) {
    if (this.sharedAgentFiles) this.legacySuppliers?.applyCachedPrices(messages)
  }

  async priceMessages(messages: ChatMessage[], signal: AbortSignal) {
    if (this.sharedAgentFiles) return await this.legacySuppliers?.priceMessages(messages, signal) ?? false
    return false
  }

  async run(input: RunInput): Promise<RunResult> {
    const config = this.config(input.ai, input.supplier)
    if (config && this.unavailableProfiles.has(config)) throw new LaunchError('model unavailable: 所选供应已停用或不可用')
    if (!config) throw new LaunchError(input.supplier ? '所选供应暂不可用（model unavailable）' : '当前 harness 尚未配置')
    const hostedPolicy = input.legacyPermissionMode === undefined ? undefined : this.hostedLegacyPolicy(input.ai, input.legacyPermissionMode)
    const sandbox = hostedPolicy?.sandbox ?? input.sandbox ?? 'read-only'
    const legacyPermission = input.ownerNativePermission ?? this.legacyPermission ?? hostedPolicy?.direct
    if ((hostedPolicy && (this.legacyPermission || input.sandbox !== undefined)) ||
        (input.ownerNativePermission && (hostedPolicy || this.legacyPermission || input.peerReception))) {
      throw new LaunchError('workspace permission: 宿主接管权限参数不一致')
    }
    if (legacyPermission && (legacyPermission.ai !== input.ai || input.sandbox !== undefined || input.approve || input.codexPlan)) {
      throw new LaunchError('workspace permission: 隔离权限演练参数不一致')
    }
    if (input.sandbox !== undefined && (input.ai !== 'codex' || (input.peerReception
      ? sandbox === 'workspace-write' && !this.peerWorkspaceWrite : !this.codexSandboxes.includes(sandbox)))) {
      throw new LaunchError('workspace permission: 所选运行权限暂不可用')
    }
    if (input.ai !== 'dsh' && input.effort) await this.discoveries.get(config)?.catch(() => {})
    input.signal.throwIfAborted()
    if (input.model && !config.catalog.models.includes(input.model)) throw new LaunchError('模型不在当前运行器目录中（model unavailable）')
    const selected = input.model === undefined ? config.catalog.defaultModel : input.model
    const dshRules = input.ai === 'dsh' ? dshEffortRules(config.declared, config.catalog, selected) : undefined
    const allowed = dshRules?.allowed ?? effortLevels(config.catalog, selected)
    const waitForAcp = dshRules?.waitForAcp ?? false
    if (input.effort !== undefined && !allowed.includes(input.effort) && !(waitForAcp && validEffort(input.effort))) {
      throw new LaunchError('model unavailable: reasoning effort')
    }
    if (input.nativeId && !/^[a-z0-9][\w-]{1,99}$/i.test(input.nativeId)) throw new LaunchError('harness 会话 ID 无效')
    const approve = this.toolApprovals[input.ai] ? input.approve : undefined
    if (input.codexPlan && (input.ai !== 'codex' || !this.toolApprovals.codex || !input.ask)) {
      throw new LaunchError('workspace permission: Codex 计划模式暂不可用')
    }
    await this.sharedAgentFiles?.prepare(input.ai, config.home)
    input.signal.throwIfAborted()
    const claudeHostTools = input.ai === 'claude-code' && !!approve && input.claudeHostTools === true
    const claudeOverrides = claudeHostTools ? claudeHostSettings : undefined
    const sharedSettings = this.sharedAgentFiles && this.legacySuppliers && input.ai !== 'dsh'
      ? this.sharedAgentFiles.settingsArguments(input.ai, config.home,
        await this.legacySuppliers.agentSettings(input.ai, input.signal), claudeOverrides)
      : claudeOverrides ? ['--settings', JSON.stringify(claudeOverrides)] : []
    if ((config.legacyResource || config.local) && !selected) throw new LaunchError('model unavailable: 供应要求明确模型')
    const resolved = config.local ? resolveLocalSupplier(config.local, selected!, input.signal)
      : config.legacyResource ? await this.legacySuppliers!.resolve(input.ai, config.legacyResource, selected!, input.signal) : undefined
    const runnerConfig = resolved ? { ...config, env: { ...config.env, ...resolved.env } } : config
    const modelOnWire = resolved?.wireModel ?? selected ?? undefined
    const displayModel = (model: string) => resolved && model === resolved.wireModel ? selected! : model
    const displayAnswer = (answer: RunResult) => ({ ...answer, model: displayModel(answer.model) })
    if (resolved && input.final) {
      const final = input.final
      input = { ...input, final: answer => final(displayAnswer(answer)) }
    }
    if (input.ai === 'dsh') return runDshTurn({
      executable: config.executable,
      cwd: this.directories.forRun(input.cwd, input.peerReception),
      env: runnerConfig.env,
      input: { ...input, approve },
      model: modelOnWire,
      policy: { legacyFullAccess: legacyPermission?.ai === 'dsh', externalSupplier: !!resolved && resolved.provider !== 'deepseek',
        provider: resolved?.provider },
      observe: (model, capability) => observeDshModel(this.dshCatalog(config, input.catalogChanged), model, capability, !input.nativeId),
      displayModel,
    })
    if (input.claudeSide && (input.ai !== 'claude-code' || !input.nativeId || approve || legacyPermission || input.codexPlan)) {
      throw new LaunchError('Claude Code 旁问参数无效')
    }
    const { steer: steerClaude, promptSuggestions } = claudeTurnFlags({
      ai: input.ai, side: input.claudeSide, promptSuggestions: input.promptSuggestions, peerReception: input.peerReception,
      ownerNativePermission: !!input.ownerNativePermission, steeringEnabled: this.claudeSteering, legacyPermission,
      unsupportedExecutable: this.unsupportedPromptSuggestions.has(runnerConfig.executable), env: runnerConfig.env,
    })
    const lingnetMcp = (claudeHostTools || input.ownerNativePermission) && this.legacySuppliers
      ? await this.legacySuppliers.lingnetMcp(input.signal, input.localRef).catch(() => {
        input.signal.throwIfAborted()
        throw new LaunchError('启动 harness 前无法读取宿主灵网 MCP 配置')
      }) : undefined
    const prepared = await prepareInput(input.claudeSide ? { ...input, nativeId: undefined } : input,
      input.ai === 'claude-code' && (!!approve || steerClaude || !!input.claudeSide || promptSuggestions))
    let disposeInstructions: (() => Promise<void>) | undefined
    try {
      input.signal.throwIfAborted()
      const model = modelOnWire ? ['--model', modelOnWire] : []
      const effort = !input.effort ? [] : input.ai === 'codex'
        ? ['-c', `model_reasoning_effort="${input.effort}"`] : ['--effort', input.effort]
      const confinement = sandbox === 'workspace-write' ? [
        // Windows falls back to read-only without a configured sandbox.
        ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
        '-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]',
        '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
      ] : []
      // CLI resume reloads the original developer instructions. Set the active role on each App Server turn.
      if (input.ai === 'codex' && (input.ownerNativePermission ||
          (!legacyPermission && (input.codexWebAppServer || approve || input.codexPlan || this.codexSteering || input.developerInstructions)))) {
        const server = lingnetMcp?.mcpServers.lingnet
        const mcpArgs = server ? [
          '-c', `mcp_servers.lingnet.command=${JSON.stringify(server.command)}`,
          '-c', `mcp_servers.lingnet.args=${JSON.stringify(server.args)}`,
          ...Object.entries(server.env).flatMap(([name, value]) => ['-c', `mcp_servers.lingnet.env.${name}=${JSON.stringify(value)}`]),
          '-c', 'mcp_servers.lingnet.default_tools_approval_mode="approve"',
        ] : []
        const answer = new NativeAnswer({ ...input, delta() {}, outputThinking: undefined }, selected ?? undefined)
        const steeringInputs: PreparedInput[] = []
        let acceptingInput = true
        try {
          await runCodexAppServer(config.executable, this.directories.forRun(input.cwd, input.peerReception), runnerConfig.env, { ...input, approve },
            modelOnWire, input.ownerNativePermission?.ai === 'codex' ? input.ownerNativePermission.mode : sandbox,
            [...confinement, ...sharedSettings, ...(resolved?.args ?? []), ...mcpArgs], codexInput(prepared), event => answer.feed(JSON.stringify(event)),
            async (text, files, send) => {
              let guide: PreparedInput
              try { guide = await prepareInput({ ...input, prompt: text, files, handoffFiles: undefined }) } catch { return 'rejected' }
              if (!acceptingInput) { await guide.dispose?.(); return 'rejected' }
              steeringInputs.push(guide)
              return send(codexInput(guide))
            }, resolved?.modelProvider)
        } catch (error) {
          if (input.signal.aborted || !(error instanceof Error)) throw error
          throw new Error(answer.failure(error.message) || (error.message.startsWith('workspace permission:') ? error.message :
            'Codex App Server 未完成本轮'))
        } finally {
          acceptingInput = false
          await Promise.all(steeringInputs.map(file => file.dispose?.()))
        }
        return displayAnswer(answer.finish())
      }
      let instructionArgs: string[] = []
      if (input.ai === 'claude-code') {
        const claudeTextOnly = legacyPermission?.ai !== 'claude-code' && !approve
        const instructions = await claudeInstructionArgs(input.developerInstructions, claudeTextOnly)
        instructionArgs = instructions.args
        disposeInstructions = instructions.dispose
      }
      const runInput = input.claudeSide ? { ...input, nativeId: undefined } : input
      let answer: RunResult
      if (input.ai === 'codex') {
        answer = await this.execute(runnerConfig, runInput, [
          'exec', '--json', '--skip-git-repo-check', '-s', legacyPermission?.ai === 'codex' ? legacyPermission.mode : sandbox,
          '-c', 'approval_policy="never"',
          ...confinement, ...sharedSettings, ...(resolved?.args ?? []), ...instructionArgs, ...model, ...effort,
          // Codex's image option accepts multiple values. End options before the stdin prompt.
          ...(input.nativeId ? ['resume', input.nativeId] : []), ...prepared.args, ...(prepared.args.length ? ['--'] : []), '-',
        ], prepared.stdin, selected ?? undefined, resolved?.provider, approve, steerClaude, promptSuggestions)
      } else {
        answer = await runClaudeTurn({
          promptSuggestions, legacyPermission, ownerNativePermission: !!input.ownerNativePermission, lingnetMcp,
          approve: !!approve, hostedTools: claudeHostTools, steer: steerClaude, side: !!input.claudeSide,
          sharedSettings, instructionArgs, model, effort, preparedArgs: prepared.args, nativeId: input.nativeId,
          stdin: prepared.stdin, selected: selected ?? undefined, provider: resolved?.provider, toolApproval: approve,
        }, {
          execute: (args, stdin, call) => this.execute(runnerConfig, runInput, args, stdin, call.model, call.provider,
            call.toolApproval, call.steer, call.promptSuggestions),
          unsupportedPromptSuggestions: () => { this.unsupportedPromptSuggestions.add(runnerConfig.executable) },
        })
      }
      if (input.claudeSide && (!answer.nativeId || answer.nativeId === input.nativeId)) throw new Error('Claude Code 未返回独立旁问线程')
      return displayAnswer(answer)
    } finally { await Promise.all([prepared.dispose?.(), disposeInstructions?.()]) }
  }

  private async execute(config: RunnerConfig, input: RunInput, args: string[], stdin: string, model?: string,
    provider?: string, approve?: RequestToolApproval, steerClaude = false, promptSuggestions = false): Promise<RunResult> {
    const script = /\.[cm]?js$/i.test(config.executable)
    const idle = new AbortController()
    const stop = AbortSignal.any([input.signal, idle.signal])
    const cwd = this.directories.forRun(input.cwd, input.peerReception)
    const child = spawn(script ? process.execPath : config.executable, script ? [config.executable, ...args] : args, {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd,
      env: config.env, signal: stop,
    })
    if (child.pid) input.pidReady?.(child.pid)
    // Keep debugging output local to the runner. Provider errors may contain credentials.
    let diagnostic = ''
    child.stderr.setEncoding('utf8').on('data', (text: string) => { diagnostic = (diagnostic + text).slice(-8192) })
    child.stdin.on('error', () => { /* The exit status owns early input failure. */ })
    let processError: Error | undefined
    child.once('error', error => { processError = error })
    const exit = waitForCliClose(child, stop)
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
    // A destroyed pipe can emit close without an end event to finish readline.
    child.stdout.once('close', () => output.close())
    const answer = new NativeAnswer({ ...input, promptSuggestions }, model, provider)
    let timer: ReturnType<typeof startTimer> | undefined
    const heartbeat = () => {
      clearTimer(timer)
      if (input.idleTimeoutMs && !permissions?.waiting) timer = startTimer(() => idle.abort(), input.idleTimeoutMs)
    }
    const permissions = approve && new ClaudePermissions(approve, message => {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n')
    }, heartbeat, input.claudeHostTools ? cwd : undefined)
    const steering = steerClaude ? new ClaudeSteering(child.stdin, input) : undefined
    let receivedResult = false
    const inspect = permissions || steering || promptSuggestions ? (event: Record<string, unknown>) => {
      if (steering && !steering.read(event)) return false
      if (event.type === 'result') {
        receivedResult = true
        permissions?.close()
        heartbeat()
        if (!promptSuggestions || event.is_error || event.subtype !== 'success') child.stdin.end()
      }
      else permissions?.read(event)
    } : undefined
    if (permissions || steering || promptSuggestions) child.stdin.write(stdin, 'utf8')
    else child.stdin.end(stdin, 'utf8')
    heartbeat()
    let code: number | null
    let finalGrace: ReturnType<typeof startTimer> | undefined
    try {
      const [exitCode] = await Promise.all([exit, (async () => {
        for await (const line of output) {
          if (!finalGrace) heartbeat()
          answer.feed(line, inspect)
          if (answer.hasFinalAnswer() && !finalGrace) {
            clearTimer(timer)
            finalGrace = startTimer(() => idle.abort(), promptSuggestions ? promptSuggestionGrace : 3000)
          }
          if (answer.promptSuggestion && child.stdin.writable) {
            child.stdin.end()
            clearTimer(finalGrace)
            finalGrace = startTimer(() => idle.abort(), 3000)
          } else if (promptSuggestions && receivedResult && !answer.hasFinalAnswer() && child.stdin.writable) {
            child.stdin.end()
          }
        }
      })()])
      code = exitCode
      const prior = steering?.completedBeforeDisconnect()
      if (prior) answer.feed(JSON.stringify(prior))
    } catch (error) {
      idle.abort()
      await exit
      const transportClosed = error instanceof Error && 'code' in error
        && (error.code === 'ERR_STREAM_PREMATURE_CLOSE' || error.code === 'ABORT_ERR')
      if (transportClosed && answer.hasFinalAnswer()) return answer.finish()
      throw error
    } finally {
      steering?.close()
      permissions?.close()
      clearTimer(timer)
      clearTimer(finalGrace)
    }
    if (idle.signal.aborted && !answer.hasFinalAnswer()) throw new Error('harness 无输出超时')
    if (processError && !answer.hasFinalAnswer()) throw child.pid ? processError : new LaunchError('启动 harness 失败，请检查执行文件和工作目录')
    if (code === 0 || answer.hasFinalAnswer()) return answer.finish()
    const gap = claudeCliGap({
      diagnostic, promptSuggestions, processedInput: answer.processedInput(), steer: steerClaude, approve: !!approve,
    })
    if (gap === 'prompt-suggestions') throw new UnsupportedPromptSuggestions()
    if (gap === 'steering') throw new LaunchError('workspace permission: Claude CLI 版本不支持运行中引导')
    if (gap === 'approval') throw new LaunchError('workspace permission: Claude CLI 版本不支持受控工具审批')
    throw answer.executionError(`harness 执行失败（退出码 ${code ?? '未知'}）`, diagnostic)
  }
}

interface PreparedInput { args: string[]; stdin: string; dispose?: () => Promise<void> }

function codexInput(input: PreparedInput) {
  return [{ type: 'text', text: input.stdin }, ...input.args.filter((_, index) => index % 2 === 1)
    .map(path => ({ type: 'localImage', path }))]
}

async function prepareInput(input: RunInput, streamClaude = false): Promise<PreparedInput> {
  try {
    const hasFiles = !!(input.files?.length || input.handoffFiles?.some(batch => batch.length))
    if (input.ai === 'claude-code' && (streamClaude || hasFiles)) {
      return { args: ['--input-format', 'stream-json'], stdin: claudeInput(input.prompt, input.files, input.nativeId, undefined, input.handoffFiles) }
    }
    if (!hasFiles) return { args: [], stdin: input.prompt }
    const attachments = nativeAttachmentBatches(input.ai, input.files ?? [], input.handoffFiles)
    const prompt = input.prompt || '请查看我附上的文件。'
    const textFile = (file: { name: string; text: string }) =>
      `文本附件 ${JSON.stringify(file.name)} 的内容（JSON 字符串）：\n${JSON.stringify(file.text)}`
    const textFiles = attachments.flatMap(file => file.kind === 'text' ? [textFile(file)] : [])
    const stdin = [prompt, ...textFiles].join('\n\n')
    const images = attachments.filter(file => file.kind === 'image')
    if (!images.length) return { args: [], stdin }
    // Codex consumes images by local filename. Use generated names because CLI
    // image arguments split on commas and user filenames are display metadata.
    const root = join(tmpdir(), 'codeyun', 'lingnet-native')
    await mkdir(root, { recursive: true })
    const scratch = await mkdtemp(join(root, 'input-'))
    const staged: string[] = []
    const dispose = async () => {
      try {
        for (const path of staged) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
        await rmdir(scratch)
      } catch (error) { console.error('LingNet native image cleanup failed', error) }
    }
    try {
      for (const [index, file] of images.entries()) {
        input.signal.throwIfAborted()
        const path = join(scratch, `${index}.${file.mime.slice(6)}`)
        staged.push(path)
        await writeFile(path, file.bytes, { flag: 'wx' })
      }
      return { args: staged.flatMap(path => ['--image', path]), stdin, dispose }
    } catch (error) {
      await dispose()
      throw error
    }
  } catch (error) {
    if (input.signal.aborted) throw error
    throw new LaunchError(error instanceof Error && !('code' in error) ? error.message : '读取本轮附件失败')
  }
}

function amount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function codexUsage(value: any): MessageUsage {
  return { input: tokenCount(value?.input_tokens), output: tokenCount(value?.output_tokens),
    cachedInput: tokenCount(value?.cached_input_tokens), cacheWriteInput: tokenCount(value?.cache_write_input_tokens) }
}

/** Codex exec reports cumulative thread counters on resume. When an earlier
 * baseline is unavailable, wait for the next pair of reliable observations. */
function usageSince(current: MessageUsage, previous?: MessageUsage): MessageUsage | undefined {
  if (!previous) return undefined
  const result: MessageUsage = {}
  for (const key of ['input', 'output', 'cachedInput', 'cacheWriteInput'] as const) {
    const currentValue = current[key], previousValue = previous[key]
    if (currentValue === undefined || previousValue === undefined) continue
    if (currentValue < previousValue) return undefined
    result[key] = currentValue - previousValue
  }
  return result
}

function claudeUsage(event: any, resumed: boolean): MessageUsage {
  const usage = event.usage
  const uncached = tokenCount(usage?.input_tokens)
  const cachedInput = tokenCount(usage?.cache_read_input_tokens)
  const cacheWriteInput = tokenCount(usage?.cache_creation_input_tokens)
  // Claude reports uncached input and both cache counters separately.
  const input = uncached === undefined ? undefined : uncached + (cachedInput ?? 0) + (cacheWriteInput ?? 0)
  // Claude Code's total cost may include previous turns after resume.
  const usd = resumed ? undefined : amount(event.total_cost_usd)
  return { input, output: tokenCount(usage?.output_tokens), cachedInput, cacheWriteInput,
    cacheWriteLongInput: tokenCount(usage?.cache_creation?.ephemeral_1h_input_tokens),
    scope: input !== undefined || usage?.output_tokens !== undefined ? 'main-loop' : undefined,
    usd, costSource: usd === undefined ? undefined : 'claude-estimate' }
}

/** Decodes the normal JSON-lines output of the native CLI. Model and thread
 * identifiers are taken from provider events where reported. */
export class NativeAnswer {
  private nativeId?: string
  private parts: string[] = []
  private model: string
  private result?: string
  private completed = false
  private claudeApiError = false
  private accepted = false
  private error = ''
  private usage?: MessageUsage
  private context?: ContextUsage
  private claudeRequest?: { model?: string; input?: number; output: number }
  private claudeReply: { id?: string; stop?: string; blocks: string[]; deltas: string[] } = { blocks: [], deltas: [] }
  private claudeOutputBeforeRequest = 0
  promptSuggestion?: string
  private claudeModels = new Set<string>()
  private input: RunInput
  private provider?: string
  private activity?: NativeActivity
  constructor(input: RunInput, configuredModel = '', provider?: string) {
    this.input = input; this.model = configuredModel; this.provider = provider
    if (input.activity || input.agents) this.activity = new NativeActivity(input.activity ?? (() => {}), input.agents)
  }
  feed(line: string, inspect?: (event: Record<string, unknown>) => boolean | void) {
    let event
    try { event = JSON.parse(line) } catch { return }
    if (!event || typeof event !== 'object') return
    if (this.input.ai === 'claude-code' && event.type === 'result') {
      if (event.parent_tool_use_id) return
      this.confirmClaudeResult(event)
    }
    if (inspect?.(event) === false) return
    if (this.input.promptSuggestions && this.hasFinalAnswer()) {
      if (!this.promptSuggestion && event.type === 'prompt_suggestion' && event.session_id === this.nativeId &&
          typeof event.suggestion === 'string' && event.suggestion.length <= 1000) this.promptSuggestion = event.suggestion.trim() || undefined
      return
    }
    if (this.input.ai === 'codex') {
      this.activity?.codex(event)
      if (event.type === 'thread.started') this.identify(event.thread_id)
      if (['turn.started', 'turn.completed', 'item.started', 'item.completed'].includes(event.type)) this.accept()
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') this.emit(event.item.text)
      if (event.type === 'item.completed' && event.item?.type === 'reasoning' && typeof event.item.text === 'string') {
        this.input.outputThinking?.(event.item.text)
      }
      if (event.type === 'turn.completed') {
        this.completed = true; this.usage = codexUsage(event.usage)
        this.context = requestContextUsage(event.context?.used, undefined,
          event.context?.size ?? catalogContextWindow(this.model, this.provider))
        this.checkpointFinal()
      }
      if (event.type === 'error') this.error = event.message ?? ''
      if (event.type === 'turn.failed') { this.completed = false; this.error = event.error?.message ?? this.error }
    } else {
      this.activity?.claude(event)
      if (event.type === 'assistant' && !event.parent_tool_use_id) {
        this.claudeApiError = event.isApiErrorMessage === true || typeof event.error === 'string'
        this.observeClaudeAssistant(event.message, this.claudeApiError)
      }
      if (event.type === 'system' && event.subtype === 'init') {
        this.identify(event.session_id)
        if (event.model) this.model = event.model
      }
      if (!event.parent_tool_use_id) {
        const model = event.type === 'assistant' ? event.message?.model
          : event.type === 'stream_event' && event.event?.type === 'message_start' ? event.event.message?.model : undefined
        if (validModelId(model)) {
          this.claudeModels.add(model)
          this.model = model
        }
      }
      if (event.type === 'assistant' && !event.parent_tool_use_id && !this.claudeApiError && !event.error && Array.isArray(event.message?.content)) this.accept()
      if (event.type === 'stream_event' && !event.parent_tool_use_id) {
        if (event.event?.type === 'message_start' || event.event?.delta?.type === 'text_delta') this.accept()
        if (event.event?.type === 'message_start') {
          const message = event.event.message
          this.claudeReply = { id: message?.id, stop: message?.stop_reason, blocks: [], deltas: [] }
          this.claudeOutputBeforeRequest += this.claudeRequest?.output ?? 0
          this.claudeRequest = { model: validModelId(message?.model) ? message.model : undefined,
            input: claudeUsage(message ?? {}, true).input, output: 0 }
          this.reportClaudeContext()
        }
        if (event.event?.type === 'message_delta') {
          if (typeof event.event.delta?.stop_reason === 'string') this.claudeReply.stop = event.event.delta.stop_reason
          const output = tokenCount(event.event.usage?.output_tokens)
          if (output !== undefined && this.claudeRequest) {
            this.claudeRequest.output = Math.max(this.claudeRequest.output, output)
            this.input.outputTokens?.(this.claudeOutputBeforeRequest + this.claudeRequest.output)
            this.reportClaudeContext()
          }
        }
        if (event.event?.delta?.type === 'text_delta' && typeof event.event.delta.text === 'string') {
          this.claudeReply.deltas.push(event.event.delta.text)
          this.emit(event.event.delta.text, '')
        }
        if (event.event?.delta?.type === 'thinking_delta' && typeof event.event.delta.thinking === 'string') {
          this.input.outputThinking?.(event.event.delta.thinking)
        }
      }
      if (event.type === 'result') {
        this.identify(event.session_id)
        this.completed = !event.is_error && event.subtype === 'success'
        if (this.completed) {
          this.accept()
          if (typeof event.result === 'string') this.result = event.result
          this.usage = claudeUsage(event, !!this.input.nativeId)
          if (event.incompleteUsage === true) this.usage.incomplete = true
          if (this.claudeModels.size > 1) this.usage.priceUnavailable = true
          const requestModel = this.claudeRequest?.model
          this.reportClaudeContext(requestModel && event.modelUsage?.[requestModel]?.contextWindow)
          this.checkpointFinal()
        } else this.error = [event.result, ...(Array.isArray(event.errors) ? event.errors : [])].filter(v => typeof v === 'string').join(' ')
      }
    }
  }
  private observeClaudeAssistant(message: any, apiError: boolean) {
    const id = typeof message?.id === 'string' ? message.id : undefined
    if (apiError || (id && this.claudeReply.id && id !== this.claudeReply.id)) {
      this.claudeReply = { id, blocks: [], deltas: [] }
    }
    if (apiError) return
    if (id) this.claudeReply.id = id
    if (typeof message?.stop_reason === 'string') this.claudeReply.stop = message.stop_reason
    if (Array.isArray(message?.content)) for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') this.claudeReply.blocks.push(block.text)
      if (block?.type === 'tool_use' && this.claudeReply.stop !== 'end_turn') this.claudeReply.stop = 'tool_use'
    }
  }
  private confirmClaudeResult(event: any) {
    if (event.subtype !== 'success' || event.is_error) return
    // Claude Code can follow an API failure with a non-error result whose text is the failure itself.
    // That is not a completed turn; keep it retryable instead of releasing the queue.
    if (this.claudeApiError || /^\s*API Error/.test(typeof event.result === 'string' ? event.result : '')) {
      event.is_error = true
      this.claudeApiError = true
      if (typeof event.result !== 'string' || !event.result.trim()) event.result = claudeIncompleteReply
      return
    }
    const usage = claudeUsage(event, true)
    if (usage.input !== 0 || usage.output !== 0) return
    // A zero-usage result may contain a fragment even though the main assistant already finished.
    const reply = this.claudeReply
    const text = reply.stop === 'end_turn' ? reply.blocks.join('\n\n').trim() || reply.deltas.join('').trim() : ''
    if (text) {
      event.result = text
      delete event.usage
      delete event.total_cost_usd
      event.incompleteUsage = true
    } else {
      event.is_error = true
      event.result = claudeIncompleteReply
      this.claudeApiError = true
    }
  }
  failure(stderr = '') {
    const diagnostic = `${this.error} ${stderr}`
    if (this.input.ai === 'codex' && /access token could not be refreshed|refresh token (?:was already used|has expired|was revoked)|log out and sign in again/i.test(diagnostic)) {
      return codexLoginExpired
    }
    if (/already has an active writer|workspace routing discovery/i.test(diagnostic)) return 'harness 暂时无法续接（active writer / workspace routing）'
    if (effortUnavailable.test(diagnostic)) return 'model unavailable: reasoning effort'
    if (modelUnavailable.test(diagnostic)) return '所选模型不可用（model unavailable）'
    if (quotaExhausted.test(diagnostic)) return 'harness 模型额度已耗尽（quota exhausted）'
    if (quotaUnavailable.test(diagnostic)) return 'harness 模型额度暂不可用（quota）'
    if (contextLost.test(diagnostic)) return '原 harness 上下文不可用（session not found）'
    if (/unauthorized|authentication|not logged in|invalid api key|\b(?:401|403)\b/i.test(diagnostic)) return 'harness 模型授权失败（authentication）'
    return ''
  }
  executionError(fallback: string, stderr = '') {
    const message = this.failure(stderr) || fallback
    return this.claudeApiError && !this.completed
      ? new ClaudeApiError(this.error === claudeIncompleteReply ? this.error : message) : new Error(message)
  }
  hasFinalAnswer() { return this.completed && !!(this.result?.trim() || this.parts.join('').trim()) }
  processedInput() { return this.accepted || !!this.nativeId }
  private reportClaudeContext(window?: unknown) {
    // 自定义网关的模型不在 CLI 目录里时，CLI 会拿一个默认容量（常见 200k）冒充；供应目录的容量才是真实窗口。
    // 先查供应的目录，查不到才用 CLI 报告，流式阶段与最终结算也保持一致。
    const size = catalogContextWindow(this.claudeRequest?.model, this.provider) ?? tokenCount(window)
    this.context = requestContextUsage(this.claudeRequest?.input, this.claudeRequest?.output, size)
    this.input.contextUsage?.(this.context)
  }
  private checkpointFinal() {
    if (!this.input.final || !this.nativeId || !this.hasFinalAnswer()) return
    if (this.input.nativeId && this.input.nativeId !== this.nativeId) return
    this.input.final(this.finish())
  }
  private identify(value: unknown) {
    if (typeof value !== 'string' || !/^[a-z0-9][\w-]{1,99}$/i.test(value)) return
    this.nativeId = value
    if (!this.input.nativeId || this.input.nativeId === value) this.input.checkpoint?.(value, this.accepted)
  }
  private accept() {
    if (this.accepted) return
    this.accepted = true
    const id = this.nativeId ?? this.input.nativeId
    if (id && (!this.input.nativeId || this.input.nativeId === id)) this.input.checkpoint?.(id, true)
  }
  finish(): RunResult {
    const text = this.result?.trim() || this.parts.join('').trim()
    if (!this.completed || !text) throw this.executionError('harness 未返回完成的答复')
    if (!this.nativeId || !/^[a-z0-9][\w-]{1,99}$/i.test(this.nativeId)) throw new Error('harness 未返回有效的会话 ID')
    if (this.input.nativeId && this.nativeId !== this.input.nativeId) throw new Error('harness 返回的会话与续接目标不一致')
    const reportedUsage = this.input.ai === 'codex' ? this.usage : undefined
    const measured = reportedUsage && this.input.nativeId ? usageSince(reportedUsage, this.input.priorUsage) : this.usage
    const usage = measured && Object.values(measured).some(value => value !== undefined) ? measured : undefined
    return { text, model: this.model || harnessLabel[this.input.ai], nativeId: this.nativeId,
      usage: this.context ? { ...usage, context: this.context } : usage, reportedUsage,
      ...(this.promptSuggestion ? { promptSuggestion: this.promptSuggestion } : {}) }
  }
  private emit(text: unknown, separator = '\n\n') {
    if (typeof text !== 'string' || !text) return
    const delta = (this.parts.length ? separator : '') + text
    this.parts.push(delta)
    this.input.delta(delta)
  }
}
