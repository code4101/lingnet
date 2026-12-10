import { isAbsolute } from 'node:path'
import { catalogObject as object, withJsonLineProcess } from './catalog-process.ts'
import { evidenceRows as list, isolatedEvidenceHome, matchesLegacyPeerPrompt, type EvidenceRow as Row, type LegacyNativeEvidence } from './legacy-native-evidence.ts'
import { codexGoalControl } from './codex-goal.ts'
import type { ThreadGoal } from '../src/goal.ts'

export async function readLegacyCodexThreads<T>(source: string, destination: string, settings: NodeJS.ProcessEnv,
  inspect: (read: (thread: string, includeTurns?: boolean) => Promise<Row>, goal: (thread: string) => Promise<ThreadGoal | null>) => Promise<T>,
  goals = false): Promise<T> {
  const executable = settings.LINGNET_CODEX_EXECUTABLE
  if (!executable || !isAbsolute(executable) || /\.(?:cmd|bat|ps1)$/i.test(executable)) {
    throw new Error('Codex 接管核验需要明确配置隔离目录及原生程序')
  }
  const home = await isolatedEvidenceHome(settings.LINGNET_CODEX_HOME, source, destination)
  const env = { ...process.env, CODEX_HOME: home }
  return withJsonLineProcess(executable, home, env, ['app-server', '--listen', 'stdio://', '-c', 'check_for_update_on_startup=false',
    '-c', 'features.plugins=false', '-c', 'features.plugin_discovery_prefetch=false',
    ...(goals ? ['-c', 'features.goals=true'] : [])], AbortSignal.timeout(90_000), async (write, read) => {
    let sequence = 0
    async function request(method: string, params: Row) {
      const id = ++sequence
      write({ id, method, params })
      for (;;) {
        const message = await read()
        if (message.id !== id || typeof message.method === 'string') continue
        if (message.error || !message.result) throw new Error('Codex 接管线程核验失败')
        return object(message.result)
      }
    }
    await request('initialize', { clientInfo: { name: 'lingnet-takeover', version: '2' },
      ...(goals ? { capabilities: { experimentalApi: true } } : {}) })
    write({ method: 'initialized' })
    return inspect(async (threadId, includeTurns = true) => object((await request('thread/read', { threadId, includeTurns })).thread),
      threadId => codexGoalControl(request, threadId)())
  }, 256 * 1024 * 1024)
}

export function matchLegacyCodexEvidence(row: Row, priorThread: unknown, expectedId: string, thread: Row): LegacyNativeEvidence | undefined {
  return matchLegacyCodexPrompt(row, expectedId, thread, prompt => matchesLegacyPeerPrompt(prompt, row, false) ||
    (expectedId === priorThread && matchesLegacyPeerPrompt(prompt, row, true)))
}

export type LegacyResumeLineage = (inputs: readonly { prompt: string; timestamp: number }[]) => boolean
export type LegacyOriginalInput = { prompt: string; matches: (content: unknown) => boolean }

function codexUserPrompt(turn: Row, original?: LegacyOriginalInput) {
  const users = list(turn.items).filter(item => item.type === 'userMessage')
  if (users.length !== 1) return
  const content = users[0]!.content
  if (original) return original.matches(content) ? original.prompt : undefined
  const inputs = list(content)
  if (inputs.length === 1 && inputs[0]?.type === 'text' && typeof inputs[0].text === 'string') return inputs[0].text
}

function codexTurnStart(turn: Row, earliest: number) {
  return typeof turn.startedAt === 'number' && Number.isSafeInteger(turn.startedAt) && turn.startedAt >= earliest &&
    typeof turn.status === 'string' && ['completed', 'interrupted', 'inProgress', 'failed'].includes(turn.status) ? turn.startedAt : undefined
}

function matchCodexResumes(turns: Row[], earliest: number, matchesLineage: LegacyResumeLineage, original?: LegacyOriginalInput) {
  const inputs: { prompt: string; timestamp: number }[] = []
  const seen = new Set<string>()
  let lastStart = 0
  let lastEnd = 0
  for (const turn of turns) {
    const started = codexTurnStart(turn, earliest)
    const prompt = codexUserPrompt(turn, inputs.length ? undefined : original)
    const ended = turn.completedAt ?? 0
    if (started === undefined || started <= lastStart || started < lastEnd || prompt === undefined ||
      typeof turn.id !== 'string' || !turn.id || seen.has(turn.id) ||
      (turn.completedAt != null && (typeof ended !== 'number' || !Number.isSafeInteger(ended) || ended < started))) return false
    seen.add(turn.id)
    inputs.push({ prompt, timestamp: started * 1000 })
    lastStart = started
    lastEnd = Number(ended)
  }
  return matchesLineage(inputs)
}

export function matchLegacyCodexPrompt(row: Row, expectedId: string, thread: Row, matches: (prompt: string) => boolean,
  sources = ['exec'], matchesLineage?: LegacyResumeLineage, originalInput?: LegacyOriginalInput): LegacyNativeEvidence | undefined {
  if (thread.id !== expectedId || typeof thread.source !== 'string' || !sources.includes(thread.source) || thread.parentThreadId || thread.forkedFromId ||
    typeof row.started_at !== 'number' || !Number.isFinite(row.started_at) || row.started_at <= 0) return
  const earliest = Math.floor(row.started_at)
  const turns = list(thread.turns)
  const latest = turns.at(-1)
  if (!latest || codexTurnStart(latest, earliest) === undefined) return
  if (matchesLineage) {
    const original = turns.findIndex(turn => {
      const text = codexUserPrompt(turn, originalInput)
      return codexTurnStart(turn, earliest) !== undefined && text !== undefined && matches(text)
    })
    if (original < 0 || (original < turns.length - 1 && !matchCodexResumes(turns.slice(original), earliest, matchesLineage, originalInput))) return
  } else {
    const prompt = codexUserPrompt(latest)
    if (prompt === undefined || !matches(prompt)) return
  }
  const final = latest.status === 'completed' ? list(latest.items).findLast(item => item.type === 'agentMessage' &&
    (item.phase === 'final_answer' || item.phase == null) && typeof item.text === 'string' && item.text.trim())?.text : undefined
  return { nativeId: expectedId, ...(typeof final === 'string' ? { final } : {}) }
}
