import { mkdtemp, mkdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeApprovalArgs } from './claude-permissions.ts'
import type { Harness } from '../src/domain.ts'
import type { LegacyCliPermission } from './legacy-native-permissions.ts'
import type { RequestToolApproval } from './tool-approvals.ts'
import type { RunResult } from './harness.ts'

/** 探测到旧版 CLI 不支持该参数后，重试时从参数表里移除同一个标记。 */
export const promptSuggestionFlag = '--prompt-suggestions'

/** CLI 拒绝下一句建议参数时抛出，由回合入口换掉参数重试。 */
export class UnsupportedPromptSuggestions extends Error {}

const textOnlyNotice = '本轮未启用工具，无法读取或修改本机文件、执行命令。若请求需要这些操作，请说明当前限制，勿承诺稍后执行。'

export interface ClaudeFlagOptions {
  ai: Harness
  side?: boolean
  promptSuggestions?: boolean
  peerReception?: boolean
  ownerNativePermission?: boolean
  steeringEnabled: boolean
  legacyPermission?: LegacyCliPermission
  unsupportedExecutable: boolean
  env: NodeJS.ProcessEnv
}

/** 旁问、引导和建议三个开关只由 Claude 的输入与宿主状态决定。 */
export function claudeTurnFlags(options: ClaudeFlagOptions) {
  const claude = options.ai === 'claude-code'
  return {
    steer: claude && !options.side &&
      (!!options.ownerNativePermission || (options.steeringEnabled && !options.legacyPermission)),
    promptSuggestions: claude && options.promptSuggestions === true && !options.side && !options.peerReception &&
      !options.unsupportedExecutable &&
      !['false', '0'].includes(options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION?.toLowerCase() ?? ''),
  }
}

/** CLI 退出后按诊断文本识别旧版参数缺口，顺序与既有报错分支一致。 */
export type ClaudeCliGap = 'prompt-suggestions' | 'steering' | 'approval'

export interface ClaudeDiagnosticOptions {
  diagnostic: string
  promptSuggestions: boolean
  processedInput: boolean
  steer: boolean
  approve: boolean
}

export function claudeCliGap(options: ClaudeDiagnosticOptions): ClaudeCliGap | undefined {
  if (options.promptSuggestions && !options.processedInput &&
      /(?:unknown|unrecognized) option ['"]?--prompt-suggestions\b/i.test(options.diagnostic)) return 'prompt-suggestions'
  if (options.steer && /(?:unknown|unrecognized) option[^\n]*--replay-user-messages/i.test(options.diagnostic)) return 'steering'
  if (options.approve && /(?:unknown|unrecognized) option[^\n]*--(?:restricted|safe-mode|permission-prompt-tool)|invalid choice[^\n]*manual/i.test(options.diagnostic)) return 'approval'
}

export interface ClaudeInstructions {
  args: string[]
  dispose?: () => Promise<void>
}

/** developer instructions 通过临时文件传给 CLI；文本模式附上无工具提示。 */
export async function claudeInstructionArgs(instructions: string | undefined, textOnly: boolean): Promise<ClaudeInstructions> {
  if (!instructions) return { args: textOnly ? ['--append-system-prompt', textOnlyNotice] : [] }
  const root = join(tmpdir(), 'codeyun', 'lingnet-native')
  await mkdir(root, { recursive: true })
  const scratch = await mkdtemp(join(root, 'peer-instructions-'))
  const path = join(scratch, 'instructions.md')
  const dispose = async () => {
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(scratch)
  }
  const text = textOnly ? `${instructions}\n\n${textOnlyNotice}` : instructions
  await writeFile(path, text, { flag: 'wx', mode: 0o600 })
  return { args: ['--append-system-prompt-file', path], dispose }
}

/** Claude Code 回合只需要拼装选项；进程、流解析和审批执行仍归 NativeRunner。 */
export interface ClaudeTurnOptions {
  promptSuggestions: boolean
  legacyPermission?: LegacyCliPermission
  ownerNativePermission?: boolean
  lingnetMcp?: object
  approve: boolean
  hostedTools: boolean
  steer: boolean
  side: boolean
  sharedSettings: readonly string[]
  instructionArgs: readonly string[]
  model: readonly string[]
  effort: readonly string[]
  preparedArgs: readonly string[]
  nativeId?: string
}

/** Claude Code CLI 参数表。顺序属于既有契约，调用方只提供语义开关。 */
export function claudeTurnArgs(options: ClaudeTurnOptions): string[] {
  const {
    promptSuggestions, legacyPermission, ownerNativePermission, lingnetMcp, approve, hostedTools,
    steer, side, sharedSettings, instructionArgs, model, effort, preparedArgs, nativeId,
  } = options
  return [
    '-p', '--verbose', '--output-format', 'stream-json', '--include-partial-messages',
    ...(promptSuggestions ? [promptSuggestionFlag] : []),
    ...(legacyPermission?.ai === 'claude-code' ? ['--permission-mode', legacyPermission.mode,
      ...(ownerNativePermission ? ['--setting-sources', 'user,project,local'] : []),
      ...(lingnetMcp ? ['--mcp-config', JSON.stringify(lingnetMcp)] : [])]
      : approve ? claudeApprovalArgs(hostedTools, lingnetMcp ?? { mcpServers: {} }) : ['--permission-mode', 'default', '--tools', '']),
    ...(steer ? ['--replay-user-messages'] : []),
    ...(side ? ['--fork-session', '--no-session-persistence', '--strict-mcp-config'] : []),
    ...sharedSettings, ...instructionArgs, ...model, ...effort, ...preparedArgs,
    ...(nativeId ? ['--resume', nativeId] : []),
  ]
}

export interface ClaudeTurnInvocation extends ClaudeTurnOptions {
  stdin: string
  selected?: string
  provider?: string
  toolApproval?: RequestToolApproval
}

/** 宿主只提供执行能力和“这个可执行文件不支持建议”的回执。 */
export interface ClaudeTurnHost {
  execute(args: string[], stdin: string, call: {
    model?: string; provider?: string; toolApproval?: RequestToolApproval; steer: boolean; promptSuggestions: boolean
  }): Promise<RunResult>
  unsupportedPromptSuggestions(): void
}

/** 一条 Claude 回合：参数装配、建议参数重试和结果回传；进程、流解析仍由宿主执行。 */
export async function runClaudeTurn(invocation: ClaudeTurnInvocation, host: ClaudeTurnHost): Promise<RunResult> {
  const { stdin, selected, provider, toolApproval, steer, promptSuggestions } = invocation
  const args = claudeTurnArgs(invocation)
  try {
    return await host.execute(args, stdin, { model: selected, provider, toolApproval, steer, promptSuggestions })
  } catch (error) {
    if (!(error instanceof UnsupportedPromptSuggestions)) throw error
    host.unsupportedPromptSuggestions()
    // 旧版 CLI 不认识建议参数时去掉标记重试，其余参数保持不变。
    return host.execute(args.filter(arg => arg !== promptSuggestionFlag), stdin,
      { model: selected, provider, toolApproval, steer, promptSuggestions: false })
  }
}
