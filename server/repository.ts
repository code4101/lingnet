import { createHash, randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { imageMime, nativeAttachments, nativeAttachmentSizes } from '../src/attachments.ts'
import { FolderAccess } from './folder-access.ts'
import { aclMarker, type AclBinding } from './acl-binding.ts'
import { SessionComments } from './session-comments.ts'
import { MessageCollection } from './message-collection.ts'
import { feedbackDetails, feedbackTagText, splitFeedbackTags } from './feedback-details.ts'
import { FeedbackCatalog } from './feedback-catalog.ts'
import { hasFeedback, queueAutomaticPlanMinimum, type FeedbackCategory, type FeedbackTaxonomy } from '../src/domain.ts'
import type { LegacyAgentRepair, LegacyArchiveRepair, LegacyHistoryImport, MigratedAutoPlan } from './legacy-stage.ts'
import type { LegacyCheckpointImage } from './legacy-reader.ts'
import type { HostedCheckpointProof, HostedCheckpointSource } from './legacy-hosted-checkpoints.ts'
import type { HostedGoalProof } from './legacy-hosted-goals.ts'
import type { HostedThreadProof } from './legacy-hosted-threads.ts'
import type { LegacyPeerThreadBinding } from './legacy-peer-task-takeover.ts'
import { importedTrigger, saveTrigger, sessionTriggerSchema, SessionTriggerStore, triggerDeadline, triggerReceiptPrefix, triggerText,
  type TriggerPermission } from './session-triggers.ts'
import type { SessionTrigger } from '../src/session-trigger.ts'
import { isDeepStrictEqual } from 'node:util'
import type { TriggerObservation } from './trigger-observers.ts'
import type { LegacyDocumentGroup } from './legacy-documents.ts'
import type { LegacyPersonalGroup } from './legacy-personal-cards.ts'
import { SessionDocuments } from './session-documents.ts'
import { ChatRetryStore } from './chat-retry-store.ts'
import { DraftTitleReceiptStore } from './draft-title-receipt-store.ts'
import { RuntimePreferenceStore } from './runtime-preference-store.ts'
import { SessionCardStore } from './session-card-store.ts'
import { FolderSourceStore, folderSourcesSchema } from './folder-source-store.ts'
import { SessionReadStore } from './session-read-store.ts'
import { FolderLayoutStore } from './folder-layout-store.ts'
import { FolderSidebarStore } from './folder-sidebar-store.ts'
import { FolderDefaultsStore } from './folder-defaults-store.ts'
import { ServiceError } from './service-error.ts'
import { legacyAttemptInput, legacyQueueControl, legacyTriggerOptions } from './legacy-outbox.ts'
import type { LegacyContinuation, LegacyOutboxState } from '../src/domain.ts'
import { codexLoginExpired, initialAttempt, type NativeAttempt } from './native-recovery.ts'
import { combinationSupplier } from './runtime-model.ts'
import type { LegacySessionSupplier } from './legacy-combination.ts'
import type { CombinationPolicy } from '../src/combination-settings.ts'
import type { RunResult, SteerResult } from './harness.ts'
import type { ThreadGoal } from '../src/goal.ts'
import { completePeerTask, legacyPeerTaskSelection, listPeerTaskSessions, peerCancellation, peerTaskExecution, peerTaskFolder, peerTaskQueueSchema, peerTaskSession, peerTaskTurn, recordPeerTask, startPeerTask,
  type LegacyPeerTakeover, type PeerTaskAdmission } from './peer-task-queue.ts'
import type { QueuePlanRow } from './queue-planner.ts'
import { terminalPlanFolder, type TerminalPlanSource } from './terminal-queue-plans.ts'
import { queuePlanTaskLimit, type QueuePlanBranch, type QueuePlanGroup, type QueuePlanSource } from '../src/domain.ts'
import { agentActive, mergeAgentEvidence, type AgentActivity } from '../src/agents.ts'
import { keyOf, harnesses, type Attachment, type ChatMessage, type Conversation, type Excerpt,
  commentTextLimit, folderRoles, type ArchivePage, type ArchiveQuery, type CollectionQuery, type CommentPage, type DeliveryDecision, type DeliveryEvidence, type Folder, type FolderGrants, type FolderRole, type FolderSort, type Harness, type HistoryPage, type Memo, type MessageUsage, type Overview, type QueueControl, type QueueItem, type Selection, type Session, type SessionPlacement, type SessionRef, type ToolActivity, type TurnStep, type Viewer } from '../src/domain.ts'
import type { MigratedControlRuntime, NewQueueControl, QueueControlRuntime, RuntimeModels } from '../src/domain.ts'
import type { FolderSupplierSetting, FolderUpdateOptions } from '../src/domain.ts'
import type { LegacyFolderDefaults, LegacyFolderRepair, RepairFolder } from './legacy-folder-repair.ts'
import { codexSandboxes, type CodexSandbox } from '../src/domain.ts'
import { effortLevels } from '../src/runtime-efforts.ts'
import { archivedAutomaticSession, archivedTerminalSession, automaticArchiveFolder, terminalArchiveFolder } from './terminal-history.ts'
import { handoffPartCharacters, handoffRecentParts, sessionBranchHandoff, sessionHandoff, type HandoffMessage } from './session-handoff.ts'
import { branchPrompt } from '../src/branch.ts'
import type { DraftTitle, SessionRenewal } from '../src/domain.ts'

export { ServiceError } from './service-error.ts'
type StoredLegacyCheckpoint = LegacyContinuation & { nativeDocumentText?: string; nativeImageInputs?: LegacyCheckpointImage[] }
interface SessionRow {
  key: string; ai: Harness; id: string; folder: string; name: string
  parent: string | null; updated: number; archived: number; pinned?: number
  pinned_rank?: number | null; branch_message?: string | null; cwd?: string | null
}
interface FolderRow extends Omit<Folder, 'writable'> { removed?: number }
import type { RuntimeChoice, RuntimePreferences } from '../src/runtime-preferences.ts'
import { chatRetryMax, chatRetryMaxSeconds, type ChatRetryPolicy, type ChatRetrySettings } from '../src/chat-retry.ts'

export const dshAttachmentReferenceSchema = `CREATE TABLE IF NOT EXISTS dsh_attachment_references (
  session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
  attachment TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  directory TEXT NOT NULL, filename TEXT NOT NULL,
  PRIMARY KEY(session, attachment, directory, filename)
);`
export const draftTitleReceiptSchema = `CREATE TABLE IF NOT EXISTS draft_title_receipts (
  item TEXT PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE, session TEXT NOT NULL REFERENCES sessions(key),
  name TEXT NOT NULL, revision INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS draft_title_session ON draft_title_receipts(session);`
interface QueuedRow {
  id: string; session: string; text: string; attachments: string
  state: QueueItem['state']; error: string; created: number; retry_at?: number | null
  model?: string | null; modelPinned?: number; effort?: string | null; blocked?: QueueItem['modelBlocked']
  supplier?: string | null
  sandbox?: CodexSandbox | null
  runner_default_permission?: number
  codex_plan?: number
  goal?: number
  weight?: number
  watched?: number
  approval_actor?: string | null
  native_permission?: string | null
  approval_shared?: number
  not_before?: number | null; lease_until?: number | null; editable?: number
  kind?: QueueControl['kind'] | null; resume_at?: number | null; control_model?: string | null; control_effort?: string | null
  control_model_reset?: number
  control_runtime?: string | null
  legacy_outbox?: string | null
  legacy_resolved?: number
  plan_sources?: string | null
  priority_guide?: number
  interrupted?: string | null
  peer_task?: number
  triggered?: number
}
interface GoalWake {
  target: SessionRef; nativeId: string; supplier?: string; generation: string; due: number
}
/** 自动续接沿用上一轮实际执行的权限，避免队列项丢失发送者上下文后无法运行。 */
export interface GoalPermission {
  sandbox?: CodexSandbox | null
  nativePermission?: string | null
  approvalActor?: string | null
  approvalShared?: boolean
}
const goalDelay = 2_000
const goalRoundLimit = 200
const goalSchedulingSchema = `CREATE TABLE IF NOT EXISTS goal_wakes (
  session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
  native_id TEXT NOT NULL, generation TEXT NOT NULL, due INTEGER NOT NULL, rounds INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0 CHECK(held IN (0,1)),
  sandbox TEXT DEFAULT 'read-only' CHECK(sandbox IN ('read-only','workspace-write')),
  native_permission TEXT, approval_actor TEXT,
  approval_shared INTEGER NOT NULL DEFAULT 0 CHECK(approval_shared IN (0,1))
);
CREATE TABLE IF NOT EXISTS goal_cadences (
  session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, interval_ms INTEGER NOT NULL CHECK(interval_ms>0)
);`
type ControlRuntimeValidator = (target: SessionRef, runtime: MigratedControlRuntime) => MigratedControlRuntime
export const queueEditLeaseMs = 5 * 60_000
function controlOf(row: QueuedRow): QueueControl | undefined {
  if (row.kind === 'pause') return { kind: 'pause', resumeAt: row.resume_at ?? null }
  if (row.kind === 'model') {
    const effort = row.control_effort === '' ? null : row.control_effort ?? undefined
    if (row.control_runtime) return { kind: 'model', runtime: JSON.parse(row.control_runtime) as QueueControlRuntime,
      ...(row.control_model_reset ? { model: null } : row.control_model ? { model: row.control_model } : {}),
      ...(effort === undefined ? {} : { effort }) }
    if (row.control_model_reset || row.control_model) return { kind: 'model', model: row.control_model_reset ? null : row.control_model!,
      ...(effort === undefined ? {} : { effort }) }
    if (effort !== undefined) return { kind: 'model', effort }
  }
}
function migratedQueueControl(item: QueuedRow, source: NonNullable<QueueItem['legacy']>) {
  const runtime = item.control_runtime ? JSON.parse(item.control_runtime) as MigratedControlRuntime : undefined
  return legacyQueueControl(source, runtime?.supplier)
}
type QueuePlacement = { anchor: string; side: 'before' | 'after' }
const currentModelControl = 'current-model'
interface SubmitOptions {
  requested?: string | null; defaultModel?: string; allowed: string[]; notBefore?: number
  reopenArchived?: true
  effort?: string | null; draftEffort?: string | null; allowedEfforts?: readonly string[]
  draftTitle?: DraftTitle
  catalog?: RuntimeModels
  supplier?: string | null
  resolveDraftSupplier?: (setting: FolderSupplierSetting) => { supplier: string | null; catalog: RuntimeModels }
  sandbox?: CodexSandbox
  runnerDefaultPermission?: true
  codexPlan?: boolean
  hostToolApproval?: boolean | 'shared'
  ownerNativeDefault?: string
  legacyDraftPermission?: string
  draftPermission?: string | null
  resolveDraftPermission?: (mode: string) => boolean
  legacyBrowserGuide?: true
  requestedCwd?: string; defaultCwd?: string; resolveCwd?: (value: string) => string | undefined
}
const priorityGuideSchema = `CREATE TABLE IF NOT EXISTS queue_interrupt_guides (
  session TEXT NOT NULL REFERENCES sessions(key),
  item TEXT NOT NULL PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE,
  interrupted TEXT
);
CREATE INDEX IF NOT EXISTS queue_priority_guides_session ON queue_interrupt_guides(session);
CREATE UNIQUE INDEX IF NOT EXISTS queue_active_interrupt_session ON queue_interrupt_guides(session)
  WHERE interrupted IS NOT NULL;`

/** Upgrade the one-guide layout while holding the caller's write transaction. */
export function migratePriorityGuideSchema(db: DatabaseSync) {
  const singleGuide = db.prepare('PRAGMA table_info(queue_interrupt_guides)').all()
    .some(column => column.name === 'session' && column.pk === 1)
  if (!singleGuide) { db.exec(priorityGuideSchema); return }
  db.exec('ALTER TABLE queue_interrupt_guides RENAME TO previous_interrupt_guides')
  db.exec(priorityGuideSchema)
  db.exec(`INSERT INTO queue_interrupt_guides (session,item,interrupted)
    SELECT session,item,interrupted FROM previous_interrupt_guides;
    DROP TABLE previous_interrupt_guides;`)
}

const legacyMessageKey = (session: string, id: string) =>
  'legacy-' + createHash('sha256').update(JSON.stringify([session, id])).digest('hex')
interface AgentRow extends AgentActivity { running: number | null }
interface MessageRow { seq: number; id: string; role: ChatMessage['role']; text: string; created: number; model: string; attachments: string; usage: string | null; activity: string | null; running: number | null; favorite: number; watched?: number | null; trace: string | null; plan_sources?: string | null }

/** One stored message, used by the host's read-only daily diary export. */
export interface DiaryMessageRow { session: string; id: string; role: 'user' | 'assistant'; text: string; created: number; seq: number }
export interface DiaryWorkloadRow { session: string; id: string; role: 'user' | 'assistant'; created: number; seq: number; running: number }
export interface IncomingFile { name: string; type: string; bytes: Uint8Array }
interface QueueEdit { text: string; retain: string[]; files: IncomingFile[]; notBefore?: number | null; revision?: string }

function queueEditRevision(row: { text?: unknown; attachments?: unknown; not_before?: unknown }) {
  return createHash('sha256').update(JSON.stringify([row.text, row.attachments, row.not_before ?? null])).digest('hex')
}

function processExists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

export class Repository {
  readonly db: DatabaseSync
  private readonly path: string
  private readonly restricted: boolean
  private readonly readOnly: boolean
  private readonly writeRehearsal: boolean
  private readonly nativeTakeover: boolean
  private readonly hasLegacyOutbox: boolean
  private readonly hasLegacyReceipts: boolean
  private readonly hasLegacyCheckpoints: boolean
  private readonly hasLegacySuppliers: boolean
  private readonly hasQueuePlanSources: boolean
  private readonly hasSessionSuppliers: boolean
  private readonly reads: SessionReadStore
  private readonly hasSessionRunFailures: boolean
  private readonly hasSessionRenewals: boolean
  private readonly hasAgentDetails: boolean
  private readonly hasLegacyAgents: boolean
  private readonly hasThreadSupplier: boolean
  private readonly hasThreadPredecessors: boolean
  private readonly sharing: FolderAccess
  private readonly triggerStore: SessionTriggerStore
  private readonly comments: SessionComments
  private readonly collection: MessageCollection
  private readonly taxonomyCatalog: FeedbackCatalog
  private readonly recoverNative: boolean
  private hasLayout: boolean
  private readonly folderLayout: FolderLayoutStore
  private readonly folderSources: FolderSourceStore
  private readonly folderSidebar: FolderSidebarStore
  private readonly folderDefaults: FolderDefaultsStore
  private hasLocations: boolean
  private hasFolderLocations: boolean
  private hasQueueControls: boolean
  private hasModels: boolean
  private readonly runtimePreferenceStore: RuntimePreferenceStore
  private readonly chatRetryStore: ChatRetryStore
  private readonly draftTitleReceipts: DraftTitleReceiptStore
  private readonly cards: SessionCardStore
  private hasEffort: boolean
  private hasEffortDefaults: boolean
  private hasControlEffort: boolean
  private hasControlModelReset: boolean
  private hasControlRuntime: boolean
  private hasQueuePolicies: boolean
  private hasAutoQueuePlan: boolean
  private hasAutoQueuePlanSettings: boolean
  private hasLegacySessionPermissions: boolean
  private hasAttempts: boolean
  private hasReconciliations: boolean
  private hasQueueWeight: boolean
  private hasWatches: boolean
  private readonly hasInterruptGuides: boolean
  private readonly hasSteeredMessages: boolean
  private readonly hasSteerSplits: boolean
  private readonly hasPeerTaskCancellations: boolean
  private readonly hasPeerTaskLegacyReceipts: boolean
  private owner?: string
  constructor(path: string, seed = false, readOnly = false, recoverNative = false, hosted = false, rehearsal?: AclBinding,
    rehearsalMode: boolean | 'native-takeover' = false) {
    const writeRehearsal = rehearsalMode === true
    const nativeTakeover = rehearsalMode === 'native-takeover'
    if ((rehearsal && (!hosted || recoverNative !== nativeTakeover || (!readOnly && !rehearsalMode))) ||
      (rehearsalMode && (!rehearsal || readOnly))) throw new ServiceError(409, 'ACL 候选须使用匹配的隔离预演模式')
    this.recoverNative = recoverNative
    this.path = path
    this.restricted = !!rehearsal
    this.readOnly = readOnly
    this.writeRehearsal = writeRehearsal
    this.nativeTakeover = nativeTakeover
    this.db = new DatabaseSync(path, { readOnly })
    this.hasLegacyOutbox = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_outbox_state'").get()
    this.hasLegacyReceipts = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_submission_keys'").get()
    this.hasLegacyCheckpoints = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_turn_checkpoints'").get()
    this.hasLegacySuppliers = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_supplier_sessions'").get()
    this.hasQueuePlanSources = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_plan_sources'").get()
    this.hasSessionSuppliers = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_suppliers'").get()
    this.reads = new SessionReadStore({
      db: this.db,
      available: !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_reads'").get(),
      atomic: operation => this.atomic(operation),
    })
    this.hasSessionRunFailures = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_run_failures'").get()
    this.hasSessionRenewals = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_renewals'").get()
    this.hasLegacyAgents = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_session_agents'").get()
    const readableAgentColumns = readOnly ? this.db.prepare('PRAGMA table_info(session_agents)').all() : []
    this.hasAgentDetails = !readOnly || ['label', 'model'].every(name => readableAgentColumns.some(column => column.name === name))
    this.hasThreadSupplier = !readOnly || this.db.prepare('PRAGMA table_info(native_threads)').all().some(row => row.name === 'supplier')
    this.hasThreadPredecessors = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_thread_predecessors'").get()
    if (!readOnly) {
      const hasMarkers = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workspace_migrations'").get()
      const markers = hasMarkers ? new Set(this.db.prepare('SELECT id FROM workspace_migrations').all().map(row => row.id)) : new Set()
      const marker = nativeTakeover ? 'legacy-hosted-takeover' : 'legacy-write-rehearsal'
      const bound = rehearsalMode && rehearsal && markers.has(marker) && markers.has('legacy-history-stage') &&
        markers.has('host-workspace') && markers.has(aclMarker(rehearsal)) &&
        (!nativeTakeover || markers.has('legacy-hosted-takeover-started'))
      if ((rehearsalMode || markers.has('legacy-history-stage')) && !bound) {
        this.db.close()
        throw new ServiceError(409, '旧版历史候选只允许用恢复预览或匹配的写入演练、原生接管打开')
      }
    }
    this.sharing = new FolderAccess(this.db, !!rehearsal)
    this.triggerStore = new SessionTriggerStore({
      db: this.db,
      atomic: operation => this.atomic(operation),
      queueSession: (target, viewer) => this.queueSession(target, viewer),
      requireRole: (target, role, viewer) => this.requireSessionRole(target, role, viewer),
      canReadRule: (rule, viewer) => !!this.sharing.role(this.required({ ai: rule.ai, id: rule.session_id }).folder, viewer),
      renewalIdle: target => this.requireRenewalIdle(keyOf(target)),
      renewalPending: session => this.renewalPending(session),
      runtimeAvailable: target => this.runtimeAvailable(target),
      cancelPending: (name, target) => this.removePendingTrigger(name, target),
      enqueue: (rule, now, reason, observed) => this.enqueueSessionTrigger(rule, now, reason, observed),
    })
    this.hasLayout = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_layout'").get() !== undefined
    this.folderLayout = new FolderLayoutStore(this.db)
    this.folderSources = new FolderSourceStore(this.db,
      !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_sources'").get())
    this.folderSidebar = new FolderSidebarStore(this.db,
      !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_sidebar'").get())
    this.folderDefaults = new FolderDefaultsStore({
      db: this.db,
      available: {
        runtime: !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_runtime_defaults'").get(),
        supplier: !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_supplier_defaults'").get(),
        permission: !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_permission_defaults'").get(),
      },
      baseRuntime: folder => ({ model: this.model('folder', folder), effort: this.effort('folder', folder) }),
      checkedEffort: (options, model, previous, catalog) => this.checkedRuntimeEffort(options, model, previous, catalog),
    })
    this.hasLocations = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_locations'").get() !== undefined
    this.hasFolderLocations = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_locations'").get() !== undefined
    this.hasQueueControls = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_controls'").get() !== undefined
    this.hasModels = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_models'").get() !== undefined
    this.runtimePreferenceStore = new RuntimePreferenceStore({
      db: this.db,
      available: !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='runtime_preferences'").get(),
      atomic: operation => this.atomic(operation),
    })
    this.chatRetryStore = new ChatRetryStore({
      db: this.db,
      available: !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='chat_retry_settings'").get(),
      atomic: operation => this.atomic(operation),
    })
    this.draftTitleReceipts = new DraftTitleReceiptStore({ db: this.db })
    this.cards = new SessionCardStore(this.db)
    this.hasEffort = this.db.prepare('PRAGMA table_info(queue_models)').all().some(column => column.name === 'effort')
    this.hasQueueWeight = this.db.prepare('PRAGMA table_info(queue)').all().some(column => column.name === 'weight')
    this.hasWatches = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_watches'").get()
    this.hasEffortDefaults = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_efforts'").get()
    this.hasControlEffort = this.db.prepare('PRAGMA table_info(queue_controls)').all().some(column => column.name === 'effort')
    this.hasControlModelReset = this.db.prepare('PRAGMA table_info(queue_controls)').all().some(column => column.name === 'reset_model')
    this.hasControlRuntime = this.db.prepare('PRAGMA table_info(queue_controls)').all().some(column => column.name === 'runtime')
    this.hasQueuePolicies = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_policy'").get() !== undefined
    this.hasAutoQueuePlan = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_autoplan'").get() !== undefined
    this.hasAutoQueuePlanSettings = this.db.prepare('PRAGMA table_info(queue_autoplan)').all().some(column => column.name === 'settings')
    this.hasLegacySessionPermissions = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_session_permissions'").get()
    this.hasAttempts = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_attempts'").get() !== undefined
    this.hasReconciliations = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_reconciliations'").get() !== undefined
    this.hasInterruptGuides = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_interrupt_guides'").get()
    this.hasSteeredMessages = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='queue_steered_messages'").get()
    this.hasSteerSplits = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='steer_reply_splits'").get()
    this.hasPeerTaskCancellations = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='peer_task_cancellations'").get()
    this.hasPeerTaskLegacyReceipts = !readOnly || !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='peer_task_legacy_receipts'").get()
    this.db.function('search_fold', { deterministic: true }, value => String(value ?? '').toLowerCase())
    if (readOnly) {
      const marked = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='workspace_migrations'").get()
      const markers = marked ? this.db.prepare('SELECT id FROM workspace_migrations').all().map(row => row.id) : []
      if (rehearsal && (!markers.includes(aclMarker(rehearsal)) || !markers.includes('host-workspace') || !markers.includes('legacy-history-stage'))) {
        this.db.close()
        throw new ServiceError(409, '权限候选与当前宿主核验端点不匹配')
      }
      if (!rehearsal && markers.includes('host-workspace')) {
        this.db.close()
        throw new Error('宿主账号数据不能以匿名恢复预览打开')
      }
      this.comments = new SessionComments(this.db, true)
      this.collection = new MessageCollection(this.db)
      this.taxonomyCatalog = new FeedbackCatalog(this.db)
      return
    }
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS workspace_migrations (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, harness TEXT NOT NULL, color TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS folder_sidebar (
        folder TEXT PRIMARY KEY REFERENCES folders(id), harness TEXT, display_limit INTEGER CHECK(display_limit BETWEEN 0 AND 1000)
      );
      CREATE TABLE IF NOT EXISTS folder_runtime_defaults (
        folder TEXT NOT NULL REFERENCES folders(id), harness TEXT NOT NULL, model TEXT, effort TEXT,
        PRIMARY KEY(folder,harness)
      );
      CREATE TABLE IF NOT EXISTS folder_supplier_defaults (
        folder TEXT NOT NULL REFERENCES folders(id), harness TEXT NOT NULL, supplier TEXT, legacy_resource TEXT,
        CHECK(supplier IS NULL OR legacy_resource IS NULL), PRIMARY KEY(folder,harness)
      );
      CREATE TABLE IF NOT EXISTS folder_permission_defaults (
        folder TEXT NOT NULL REFERENCES folders(id), harness TEXT NOT NULL, mode TEXT NOT NULL,
        PRIMARY KEY(folder,harness)
      );
      CREATE TABLE IF NOT EXISTS legacy_folder_defaults_proof (
        folder TEXT PRIMARY KEY REFERENCES folders(id), defaults TEXT NOT NULL
      );
      ${folderSourcesSchema}
      ${FolderAccess.schema}
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY, ai TEXT NOT NULL, id TEXT NOT NULL,
        folder TEXT NOT NULL REFERENCES folders(id), name TEXT NOT NULL,
        parent TEXT REFERENCES sessions(key), updated INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)), pinned_rank INTEGER
      );
      CREATE TABLE IF NOT EXISTS session_renewals (
        turn TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sessions(key),
        successor TEXT NOT NULL UNIQUE REFERENCES sessions(key),
        state TEXT NOT NULL CHECK(state IN ('pending','completed','failed')), error TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS session_renewals_source ON session_renewals(source);
      CREATE UNIQUE INDEX IF NOT EXISTS session_renewals_pending ON session_renewals(source) WHERE state='pending';
      CREATE TABLE IF NOT EXISTS folder_layout (
        folder TEXT PRIMARY KEY REFERENCES folders(id), rank INTEGER, sort TEXT NOT NULL DEFAULT 'created-asc', removed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS session_layout (
        session TEXT PRIMARY KEY REFERENCES sessions(key), rank INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_locations (
        session TEXT PRIMARY KEY REFERENCES sessions(key), cwd TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_suppliers (
        session TEXT PRIMARY KEY REFERENCES sessions(key), supplier TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS folder_locations (
        folder TEXT PRIMARY KEY REFERENCES folders(id), cwd TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent);
      CREATE INDEX IF NOT EXISTS sessions_archive ON sessions(archived, updated DESC, key);
      CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS attachment_source_types (
        attachment TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, type TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_owners (
        attachment TEXT PRIMARY KEY REFERENCES attachments(id), session TEXT NOT NULL REFERENCES sessions(key)
      );
      ${dshAttachmentReferenceSchema}
      CREATE TABLE IF NOT EXISTS queue (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        session TEXT NOT NULL REFERENCES sessions(key), text TEXT NOT NULL, attachments TEXT NOT NULL,
        state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, supplier TEXT,
        sandbox TEXT CHECK(sandbox IN ('read-only','workspace-write')), approval_actor TEXT,
        runner_default_permission INTEGER NOT NULL DEFAULT 0 CHECK(runner_default_permission IN (0,1)),
        approval_shared INTEGER NOT NULL DEFAULT 0 CHECK(approval_shared IN (0,1)),
        codex_plan INTEGER NOT NULL DEFAULT 0 CHECK(codex_plan IN (0,1)),
        weight INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS queue_session ON queue(session, seq);
      ${goalSchedulingSchema}
      ${sessionTriggerSchema}
      CREATE TABLE IF NOT EXISTS queue_policy (
        item TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, position INTEGER, not_before INTEGER,
        token TEXT, editor TEXT, lease_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS queue_edit_receipts (
        token TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(key), item TEXT NOT NULL,
        actor TEXT NOT NULL, fingerprint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queue_pauses (session TEXT PRIMARY KEY REFERENCES sessions(key));
      CREATE TABLE IF NOT EXISTS queue_steered_messages (
        turn TEXT NOT NULL REFERENCES queue(id) ON DELETE CASCADE,
        message TEXT NOT NULL PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS queue_steered_turn ON queue_steered_messages(turn);
      CREATE TABLE IF NOT EXISTS steer_reply_splits (
        turn TEXT PRIMARY KEY, consumed TEXT NOT NULL, continuation TEXT, updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queue_autoplan (session TEXT PRIMARY KEY REFERENCES sessions(key), generation TEXT NOT NULL, settled TEXT, settings TEXT);
      CREATE TABLE IF NOT EXISTS legacy_session_permissions (
        session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, mode TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queue_controls (
        item TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, kind TEXT NOT NULL, resume_at INTEGER, model TEXT, effort TEXT,
        reset_model INTEGER NOT NULL DEFAULT 0, runtime TEXT,
        CHECK((kind='pause' AND model IS NULL) OR (kind='model' AND model IS NOT NULL AND resume_at IS NULL))
      );
      CREATE TABLE IF NOT EXISTS queue_control_history (
        item TEXT PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE, submitted TEXT, settled TEXT
      );
      CREATE TABLE IF NOT EXISTS queue_reconciliations (
        seq INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(key), item TEXT NOT NULL,
        decision TEXT NOT NULL, actor TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS queue_reconciliation_session ON queue_reconciliations(session,seq);
      CREATE INDEX IF NOT EXISTS queue_reconciliation_item ON queue_reconciliations(item,seq);
      CREATE TABLE IF NOT EXISTS legacy_queue_resolutions (
        item TEXT PRIMARY KEY REFERENCES receipts(id), source_item TEXT NOT NULL, source_request TEXT
      );
      CREATE TABLE IF NOT EXISTS folder_models (folder TEXT PRIMARY KEY REFERENCES folders(id), model TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_models (session TEXT PRIMARY KEY REFERENCES sessions(key), model TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS folder_efforts (folder TEXT PRIMARY KEY REFERENCES folders(id), effort TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_efforts (session TEXT PRIMARY KEY REFERENCES sessions(key), effort TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_preferences (
        owner TEXT NOT NULL, ai TEXT NOT NULL, supplier TEXT NOT NULL, model TEXT NOT NULL,
        effort TEXT NOT NULL, selection_order INTEGER NOT NULL, PRIMARY KEY(owner,ai,supplier,model)
      );
      CREATE TABLE IF NOT EXISTS runtime_preference_imports (
        owner TEXT NOT NULL, ai TEXT NOT NULL, PRIMARY KEY(owner,ai)
      );
      CREATE TABLE IF NOT EXISTS chat_retry_settings (
        slot INTEGER PRIMARY KEY CHECK(slot=1),
        retry_limit INTEGER CHECK(retry_limit BETWEEN 0 AND ${chatRetryMax}),
        delay_ms INTEGER CHECK(delay_ms BETWEEN 1000 AND ${chatRetryMaxSeconds * 1000} AND delay_ms%1000=0),
        revision INTEGER NOT NULL CHECK(revision>0)
      );
      CREATE TABLE IF NOT EXISTS queue_models (item TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, model TEXT, effort TEXT,
        effort_override INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS native_attempts (
        id TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, due INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_dispatcher (
        slot INTEGER PRIMARY KEY CHECK (slot=1), pid INTEGER NOT NULL, owner TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(key), fingerprint TEXT NOT NULL);
      ${draftTitleReceiptSchema}
      CREATE TABLE IF NOT EXISTS submission_schedules (item TEXT PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE, not_before INTEGER NOT NULL);
      ${peerTaskQueueSchema}
      CREATE TABLE IF NOT EXISTS queue_plan_sources (
        item TEXT PRIMARY KEY REFERENCES receipts(id), sources TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queue_plan_transfers (
        destination TEXT PRIMARY KEY REFERENCES sessions(key), source TEXT NOT NULL REFERENCES sessions(key),
        primary_item TEXT NOT NULL REFERENCES receipts(id), folder TEXT NOT NULL,
        task TEXT NOT NULL, created INTEGER NOT NULL, inputs TEXT NOT NULL CHECK(json_valid(inputs))
      );
      CREATE TABLE IF NOT EXISTS native_threads (session TEXT PRIMARY KEY REFERENCES sessions(key), native_id TEXT NOT NULL, reported_usage TEXT, supplier TEXT);
      CREATE TABLE IF NOT EXISTS native_thread_predecessors (
        session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
        position INTEGER NOT NULL, native_id TEXT NOT NULL, supplier TEXT,
        PRIMARY KEY(session, position)
      );
      CREATE TABLE IF NOT EXISTS combination_active (session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
        model TEXT NOT NULL, supplier TEXT, PRIMARY KEY(session,model));
      CREATE TABLE IF NOT EXISTS combination_pending (session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
        model TEXT NOT NULL, supplier TEXT, PRIMARY KEY(session,model));
      CREATE TABLE IF NOT EXISTS combination_exhausted (ai TEXT NOT NULL, supplier TEXT NOT NULL,
        due INTEGER NOT NULL, observed INTEGER, PRIMARY KEY(ai,supplier));
      CREATE TABLE IF NOT EXISTS combination_policies (ai TEXT PRIMARY KEY, policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        session TEXT NOT NULL REFERENCES sessions(key), role TEXT NOT NULL,
        text TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, attachments TEXT NOT NULL DEFAULT '[]', usage TEXT,
        trace TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session, seq);
      CREATE TABLE IF NOT EXISTS session_replies (
        session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
        reply TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS session_reads (
        owner TEXT NOT NULL, session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
        reply TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, PRIMARY KEY(owner,session)
      );
      CREATE TABLE IF NOT EXISTS session_run_failures (session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS message_activity (id TEXT PRIMARY KEY REFERENCES messages(id), activity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_agents (
        session TEXT NOT NULL REFERENCES sessions(key), id TEXT NOT NULL, turn TEXT NOT NULL REFERENCES messages(id),
        status TEXT NOT NULL, task TEXT, summary TEXT, updated INTEGER NOT NULL, label TEXT, model TEXT, PRIMARY KEY(session,id)
      );
      CREATE TABLE IF NOT EXISTS legacy_session_agents (
        session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, data TEXT NOT NULL CHECK(json_type(data)='array')
      );
      CREATE TABLE IF NOT EXISTS memos (session TEXT NOT NULL REFERENCES sessions(key), id TEXT NOT NULL, text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS excerpts (session TEXT NOT NULL REFERENCES sessions(key), id TEXT NOT NULL, text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS message_watches (
        session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
        item TEXT NOT NULL,
        created INTEGER NOT NULL,
        PRIMARY KEY(session,item)
      );
      CREATE TABLE IF NOT EXISTS personal_cards (
        owner TEXT NOT NULL, session TEXT NOT NULL REFERENCES sessions(key), kind TEXT NOT NULL,
        id TEXT NOT NULL, text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(owner,session,kind,id)
      );
    `)
    this.hasLayout = true
    this.hasLocations = true
    this.hasFolderLocations = true
    this.hasQueueControls = true
    this.hasModels = true
    if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'trace')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN trace TEXT')
    }
    const agentColumns = this.db.prepare('PRAGMA table_info(session_agents)').all()
    for (const name of ['label', 'model']) {
      if (!agentColumns.some(column => column.name === name)) this.db.exec(`ALTER TABLE session_agents ADD COLUMN ${name} TEXT`)
    }
    if (!this.db.prepare('PRAGMA table_info(queue_models)').all().some(column => column.name === 'effort')) {
      this.db.exec('ALTER TABLE queue_models ADD COLUMN effort TEXT')
    }
    this.hasEffort = true
    this.hasEffortDefaults = true
    if (!this.hasControlEffort) {
      if (!this.db.prepare('PRAGMA table_info(queue_controls)').all().some(column => column.name === 'effort')) {
        this.db.exec('ALTER TABLE queue_controls ADD COLUMN effort TEXT')
      }
      this.hasControlEffort = true
    }
    if (!this.hasControlModelReset) {
      if (!this.db.prepare('PRAGMA table_info(queue_controls)').all().some(column => column.name === 'reset_model')) {
        this.db.exec('ALTER TABLE queue_controls ADD COLUMN reset_model INTEGER NOT NULL DEFAULT 0')
      }
      this.hasControlModelReset = true
    }
    if (!this.hasControlRuntime) {
      if (!this.db.prepare('PRAGMA table_info(queue_controls)').all().some(column => column.name === 'runtime')) {
        this.db.exec('ALTER TABLE queue_controls ADD COLUMN runtime TEXT')
      }
      this.hasControlRuntime = true
    }
    if (!this.db.prepare('PRAGMA table_info(queue_models)').all().some(column => column.name === 'effort_override')) {
      this.atomic(() => {
        this.db.exec('ALTER TABLE queue_models ADD COLUMN effort_override INTEGER NOT NULL DEFAULT 0')
        this.db.exec('UPDATE queue_models SET effort_override=1 WHERE effort IS NOT NULL')
      })
    }
    this.hasQueuePolicies = true
    this.hasAutoQueuePlan = true
    if (!this.hasAutoQueuePlanSettings) this.atomic(() => {
      if (!this.db.prepare('PRAGMA table_info(queue_autoplan)').all().some(column => column.name === 'settings')) {
        this.db.exec('ALTER TABLE queue_autoplan ADD COLUMN settings TEXT')
      }
    })
    this.hasAutoQueuePlanSettings = true
    this.hasLegacySessionPermissions = true
    this.hasAttempts = true
    this.hasReconciliations = true
    if (this.nativeTakeover && !this.db.prepare('PRAGMA table_info(legacy_outbox_items)').all().some(column => column.name === 'receipt_request')) {
      this.atomic(() => {
        if (!this.db.prepare('PRAGMA table_info(legacy_outbox_items)').all().some(column => column.name === 'receipt_request')) {
          this.db.exec('ALTER TABLE legacy_outbox_items ADD COLUMN receipt_request TEXT')
        }
      })
    }
    if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'usage')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN usage TEXT')
    }
    if (!this.db.prepare('PRAGMA table_info(combination_exhausted)').all().some(column => column.name === 'observed')) {
      this.db.exec('ALTER TABLE combination_exhausted ADD COLUMN observed INTEGER')
    }
    if (!this.db.prepare('PRAGMA table_info(native_threads)').all().some(column => column.name === 'reported_usage')) {
      this.db.exec('ALTER TABLE native_threads ADD COLUMN reported_usage TEXT')
    }
    for (const table of ['queue', 'native_threads']) {
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'supplier')) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN supplier TEXT`)
      }
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'sandbox')) {
      this.db.exec("ALTER TABLE queue ADD COLUMN sandbox TEXT CHECK(sandbox IN ('read-only','workspace-write'))")
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'runner_default_permission')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN runner_default_permission INTEGER NOT NULL DEFAULT 0 CHECK(runner_default_permission IN (0,1))')
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'approval_actor')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN approval_actor TEXT')
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'native_permission')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN native_permission TEXT')
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'approval_shared')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN approval_shared INTEGER NOT NULL DEFAULT 0 CHECK(approval_shared IN (0,1))')
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'codex_plan')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN codex_plan INTEGER NOT NULL DEFAULT 0 CHECK(codex_plan IN (0,1))')
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'goal')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN goal INTEGER NOT NULL DEFAULT 0 CHECK(goal IN (0,1))')
    }
    if (!this.db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'weight')) {
      this.db.exec('ALTER TABLE queue ADD COLUMN weight INTEGER NOT NULL DEFAULT 0')
    }
    this.hasQueueWeight = true
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'pinned')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
    }
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'branch_message')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN branch_message TEXT')
    }
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'pinned_rank')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN pinned_rank INTEGER')
      // 迁移旧的置顶集合时，保持当时“最近更新在前”的显示顺序。
      const update = this.db.prepare('UPDATE sessions SET pinned_rank=? WHERE key=?')
      const pinned = this.db.prepare('SELECT key FROM sessions WHERE pinned=1 ORDER BY updated DESC,key').all()
      pinned.forEach((row, rank) => update.run(rank, String(row.key)))
    }
    const goalColumns = this.db.prepare('PRAGMA table_info(goal_wakes)').all().map(row => String(row.name))
    for (const [column, definition] of [
      ['held', 'held INTEGER NOT NULL DEFAULT 0 CHECK(held IN (0,1))'],
      ['native_permission', 'native_permission TEXT'],
      ['approval_actor', 'approval_actor TEXT'],
      ['approval_shared', 'approval_shared INTEGER NOT NULL DEFAULT 0 CHECK(approval_shared IN (0,1))'],
    ] as const) {
      if (!goalColumns.includes(column)) this.db.exec(`ALTER TABLE goal_wakes ADD COLUMN ${definition}`)
    }
    try {
      this.comments = this.atomic(() => {
        migratePriorityGuideSchema(this.db)
        const hostData = !!this.db.prepare("SELECT 1 FROM workspace_migrations WHERE id='host-workspace'").get()
        if (hostData && !hosted) throw new Error('此数据目录要求启用宿主账号核验')
        if (hosted && !hostData) {
          if (this.db.prepare('SELECT 1 FROM sessions LIMIT 1').get()) throw new Error('宿主账号模式要求新工作区或经授权迁移的数据')
          this.db.exec("INSERT INTO workspace_migrations VALUES ('host-workspace');")
        }
        if (recoverNative) this.acquireDispatcher()
        if (nativeTakeover) {
          this.resumeHostedOutbox()
          this.installHostedCheckpoints()
        }
        if (!this.db.prepare("SELECT 1 FROM workspace_migrations WHERE id='attachment-owners'").get()) this.db.exec(`INSERT OR IGNORE INTO attachment_owners
          SELECT a.id,q.session FROM queue q,json_each(q.attachments) j JOIN attachments a ON a.id=json_extract(j.value,'$.id')
          UNION SELECT a.id,m.session FROM messages m,json_each(m.attachments) j JOIN attachments a ON a.id=json_extract(j.value,'$.id');
          INSERT INTO workspace_migrations VALUES ('attachment-owners');`)
        this.db.exec(`UPDATE native_threads SET reported_usage=NULL WHERE session IN (SELECT session FROM queue WHERE state='running');`)
        this.db.exec(`UPDATE queue SET state='uncertain',error='引导中断未确认，请先核对原轮' WHERE id IN
          (SELECT interrupted FROM queue_interrupt_guides WHERE interrupted IS NOT NULL);
          UPDATE queue SET state='pending',error='' WHERE id IN
          (SELECT item FROM queue_interrupt_guides WHERE interrupted IS NOT NULL);
          DELETE FROM queue_interrupt_guides WHERE interrupted IS NOT NULL;`)
        this.db.exec(`UPDATE queue SET state='uncertain',error='取消回执待核对'
          WHERE id IN (SELECT c.turn FROM peer_task_cancellations c JOIN peer_task_turns t ON t.id=c.turn WHERE t.finished IS NULL)
          ${recoverNative ? "AND NOT EXISTS (SELECT 1 FROM native_attempts a WHERE a.id=queue.id AND json_type(a.data,'$.final')='object')" : ''}`)
        this.db.exec("UPDATE peer_task_merges SET state='unknown' WHERE state='sending'")
        // Rebuild an unclaimed wake from Codex. Delivery interrupted at restart
        // needs reconciliation before any further Goal input is dispatched.
        this.db.exec(`DELETE FROM queue WHERE goal=1 AND state='pending'
          AND NOT EXISTS (SELECT 1 FROM native_attempts a WHERE a.id=queue.id);
          UPDATE queue SET state='uncertain', error='目标续跑中断，请核对结果'
          WHERE goal=1 AND state='running' AND NOT EXISTS
          (SELECT 1 FROM native_attempts a WHERE a.id=queue.id AND json_type(a.data,'$.final')='object');
          DELETE FROM goal_wakes WHERE session IN
          (SELECT session FROM queue WHERE goal=1 AND state='uncertain');`)
        if (recoverNative) this.db.exec(`UPDATE queue SET state='pending', error='服务重启后自动续接'
          WHERE state='running' AND id IN (SELECT id FROM native_attempts);`)
        this.db.exec(`UPDATE queue SET state='uncertain', error='运行中断，请核对结果后处理' WHERE state='running';`)
        this.db.exec(`UPDATE session_renewals SET state='failed', error='服务中断，换新的送达结果未确认'
          WHERE state='pending' AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.id=turn AND q.state='pending');`)
        this.db.exec(MessageCollection.schema)
        FeedbackCatalog.initialize(this.db)
        return new SessionComments(this.db, false)
      })
      this.collection = new MessageCollection(this.db)
      this.taxonomyCatalog = new FeedbackCatalog(this.db)
    } catch (error) {
      this.db.close()
      throw error
    }
    if (!hosted && !this.db.prepare('SELECT 1 FROM folders').get()) {
      this.db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)').run('default', '分组', 'codex', '#5082d9')
      if (seed) this.seed()
    }
  }

  private acquireDispatcher() {
    const row = this.db.prepare('SELECT pid FROM native_dispatcher WHERE slot=1').get()
    if (typeof row?.pid === 'number' && processExists(row.pid)) throw new ServiceError(409, '此数据目录已有 LingNet 原生运行器')
    this.owner = randomUUID()
    this.db.prepare(`INSERT INTO native_dispatcher VALUES (1,?,?) ON CONFLICT(slot) DO UPDATE SET pid=excluded.pid,owner=excluded.owner`)
      .run(process.pid, this.owner)
  }

  close() {
    if (this.owner) this.db.prepare('DELETE FROM native_dispatcher WHERE owner=?').run(this.owner)
    this.db.close()
  }

  ensureFolder(id: string, name: string, harness: Harness, color: string) {
    this.db.prepare('INSERT OR IGNORE INTO folders VALUES (?, ?, ?, ?)').run(id, name, harness, color)
  }
  ensurePeerTaskFolder(ai: Harness, hosted: boolean) {
    const id = peerTaskFolder(ai)
    this.atomic(() => {
      this.ensureFolder(id, '节点接待', ai, '#556f91')
      if (hosted) this.db.prepare('INSERT OR IGNORE INTO folder_sharing VALUES (?,?)').run(id, '')
    })
  }
  private migratedToolActivity(session: string, rows: ToolActivity[], toolOutputs?: Map<string, Uint8Array>) {
    if (!toolOutputs?.size) return rows
    return rows.map(row => {
      const bytes = toolOutputs.get(row.id)
      if (!bytes || !row.output) return row
      const full = this.addAttachment(session, { name: 'tool-output.txt.gz', type: 'application/gzip', bytes })
      return { ...row, output: { ...row.output, full } }
    })
  }
  private importLegacyAgents(key: string, rows?: readonly AgentActivity[]) {
    if (rows?.length) this.db.prepare('INSERT INTO legacy_session_agents VALUES (?,?)').run(key, JSON.stringify(rows))
  }

  installLegacyAgentHistory(repairs: readonly LegacyAgentRepair[]) {
    return this.atomic(() => {
      if (!this.nativeTakeover || !this.hasLegacyReceipts) throw new ServiceError(409, '子代理补迁要求已接管的旧版工作区')
      const original = this.db.prepare(`SELECT m.role,m.text FROM legacy_message_ids AS l
        JOIN messages AS m ON m.id=l.message WHERE l.session=? AND l.legacy_id=? AND m.session=l.session`)
      const importedToolHistory = this.db.prepare(`SELECT 1 FROM legacy_receipt_sessions WHERE session=?
        AND NOT EXISTS (SELECT 1 FROM legacy_message_ids WHERE session=?)`)
      const stored = this.db.prepare('SELECT data FROM legacy_session_agents WHERE session=?')
      const updated: SessionRef[] = []
      let agents = 0
      for (const repair of repairs) {
        const key = keyOf(repair.session)
        const matches = repair.messages.length ? repair.messages.every(message => {
          const row = original.get(key, message.id)
          return row?.role === message.role && row.text === message.text
        }) : repair.sealedToolHistory && importedToolHistory.get(key, key)
        if (!matches) throw new ServiceError(409, '原会话历史与已迁入的消息不一致：' + key)
        const previous = stored.get(key)?.data
        if (typeof previous === 'string') {
          if (previous !== JSON.stringify(repair.agents)) throw new ServiceError(409, '已有不同的子代理迁入记录：' + key)
          continue
        }
        this.importLegacyAgents(key, repair.agents)
        updated.push(repair.session)
        agents += repair.agents.length
      }
      return { updated, agents }
    })
  }
  private insertLegacyMessages(key: string, messages: LegacyHistoryImport['messages'],
    comments: NonNullable<LegacyHistoryImport['comments']>, favorites: NonNullable<LegacyHistoryImport['favorites']>) {
    const save = this.db.prepare(`INSERT INTO messages (id,session,role,text,model,created,attachments,usage) VALUES (?,?,?,?,?,?,?,?)`)
    const saveActivity = this.db.prepare('INSERT INTO message_activity (id,activity) VALUES (?,?)')
    const map = this.db.prepare('INSERT INTO legacy_message_ids VALUES (?,?,?)')
    const seen = new Set<string>()
    for (const { message, files, toolOutputs } of messages) {
      if (!message.id || message.id.length > 100 || seen.has(message.id) || !Number.isFinite(message.createdAt)) {
        throw new ServiceError(409, '旧版消息标识或时间戳不可唯一验证')
      }
      seen.add(message.id)
      const id = legacyMessageKey(key, message.id)
      const attachments = files.map(file => this.addAttachment(key, file))
      save.run(id, key, message.role, message.text, message.model ?? '', message.createdAt,
        JSON.stringify(attachments), message.usage ? JSON.stringify(message.usage) : null)
      if (message.activity?.length) saveActivity.run(id, JSON.stringify(this.migratedToolActivity(key, message.activity, toolOutputs)))
      map.run(key, message.id, id)
    }
    const findMessage = this.db.prepare(`SELECT m.id, m.role FROM legacy_message_ids AS mapping
      JOIN messages AS m ON m.id = mapping.message WHERE mapping.session=? AND mapping.legacy_id=?`)
    for (const comment of comments) {
      const message = findMessage.get(key, comment.message)
      if (!message || message.role !== comment.role) throw new ServiceError(409, '旧版评论无法核实对应消息或角色')
      const id = 'legacy-comment-' + createHash('sha256').update(JSON.stringify([key, comment.id])).digest('hex')
      this.comments.importHistory(key, String(message.id), { ...comment, id })
      this.db.prepare('INSERT INTO legacy_comment_ids VALUES (?,?)').run(id, comment.id)
    }
    for (const favorite of favorites) {
      const message = findMessage.get(key, favorite.message)
      if (!message || (favorite.role && message.role !== favorite.role)) throw new ServiceError(409, '旧版收藏无法核实对应消息或角色')
      this.collection.importFavorite(String(message.id), favorite.createdAt)
    }
  }

  private reserveLegacySubmissions(key: string, receipts: NonNullable<LegacyHistoryImport['receipts']>) {
    const reserve = this.db.prepare('INSERT OR IGNORE INTO legacy_submission_keys VALUES (?,?,?,?)')
    this.db.prepare('INSERT INTO legacy_receipt_sessions VALUES (?)').run(key)
    for (const receipt of receipts) {
      const delivered = receipt.delivered === null ? null : Number(receipt.delivered)
      reserve.run(receipt.id.trim(), key, receipt.source, delivered)
      if (receipt.requestId) reserve.run(receipt.requestId.trim(), key, 'outbox-request', delivered)
    }
    return reserve
  }

  installLegacyCodexArchives(repair: LegacyArchiveRepair) {
    return this.atomic(() => {
      if (!this.nativeTakeover || !this.hasLegacyReceipts || this.folderSource(repair.folder) !== 'archive' ||
          !this.sharing.legacyDefault(repair.folder)) throw new ServiceError(409, '当前工作区缺少同一接管批次的旧版归档权限')
      const marker = 'legacy-codex-archives:' + repair.sha256
      if (this.db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?').get(marker)) return { imported: 0, repeated: true }
      const takenThread = this.db.prepare(`SELECT session FROM (
        SELECT session FROM native_threads WHERE native_id=$id
        UNION ALL SELECT session FROM native_thread_predecessors WHERE native_id=$id
        UNION ALL SELECT q.session FROM native_attempts a JOIN queue q ON q.id=a.id WHERE json_extract(a.data,'$.nativeId')=$id
      ) WHERE session LIKE 'codex/%' LIMIT 1`)
      for (const { session } of repair.items) {
        if (session.ai !== 'codex' || session.folder !== repair.folder || !session.archived || session.parent || session.status !== 'idle' ||
            this.hasSession(session) || takenThread.get({ id: session.id })) {
          throw new ServiceError(409, '会话已存在或原生线程已绑定：' + keyOf(session))
        }
      }
      const insert = this.db.prepare('INSERT INTO sessions (key,ai,id,folder,name,parent,updated,archived) VALUES (?,?,?,?,?,NULL,?,1)')
      for (const { session, messages, agents, comments, favorites, receipts } of repair.items) {
        const key = keyOf(session)
        insert.run(key, session.ai, session.id, repair.folder, session.name, session.updatedAt)
        this.saveLegacyPermission(session, session.legacyPermissionMode)
        if (session.cwd) this.pinWorkingDirectory(session, session.cwd)
        if (session.model) this.saveModel('session', key, session.model)
        if (session.effort) this.saveEffort('session', key, session.effort)
        this.insertLegacyMessages(key, messages, comments, favorites)
        this.importLegacyAgents(key, agents)
        this.reserveLegacySubmissions(key, receipts)
      }
      this.db.prepare('INSERT INTO workspace_migrations VALUES (?)').run(marker)
      return { imported: repair.items.length, repeated: false }
    })
  }

  stageLegacyHistory({ session, folder, messages, agents }: LegacyHistoryImport) {
    this.atomic(() => {
      if (this.owner || this.db.prepare("SELECT 1 FROM workspace_migrations WHERE id IN ('host-workspace','legacy-history-stage')").get()
        || this.db.prepare('SELECT 1 FROM sessions LIMIT 1').get()) throw new ServiceError(409, '只能在新建隔离数据目录写入候选')
      const folderId = folder?.id && folder.id !== 'default' ? folder.id : 'legacy-source'
      this.ensureFolder(folderId, folder?.name ?? '旧版会话', folder?.harness ?? session.ai, folder?.color ?? '#6e8099')
      if (folder?.source) this.folderSources.save(folderId, folder.source)
      const key = keyOf(session)
      this.db.prepare('INSERT INTO sessions (key,ai,id,folder,name,parent,updated,archived) VALUES (?,?,?,?,?,NULL,?,?)').run(
        key, session.ai, session.id, folderId, session.name, session.updatedAt, Number(session.archived))
      this.saveLegacyPermission(session, session.legacyPermissionMode)
      if (session.cwd) this.pinWorkingDirectory(session, session.cwd)
      if (session.model) this.saveModel('session', key, session.model)
      if (session.effort) this.saveEffort('session', key, session.effort)
      if (folder?.model) this.saveModel('folder', folderId, folder.model)
      if (folder?.effort) this.saveEffort('folder', folderId, folder.effort)
      if (folder) this.importFolderDefaults(folderId, folder)
      const seen = new Set<string>()
      const save = this.db.prepare(`INSERT INTO messages (id,session,role,text,model,created,attachments,usage) VALUES (?,?,?,?,?,?,?,?)`)
      const saveActivity = this.db.prepare('INSERT INTO message_activity (id,activity) VALUES (?,?)')
      for (const { message, files, toolOutputs } of messages) {
        if (!message.id || message.id.length > 100 || seen.has(message.id) || !Number.isFinite(message.createdAt)) {
          throw new ServiceError(409, '旧版消息标识或时间戳不可唯一验证')
        }
        seen.add(message.id)
        const attachments = files.map(file => this.addAttachment(key, file))
        save.run(message.id, key, message.role, message.text, message.model ?? '', message.createdAt,
          JSON.stringify(attachments), message.usage ? JSON.stringify(message.usage) : null)
        if (message.activity?.length) saveActivity.run(message.id, JSON.stringify(this.migratedToolActivity(key, message.activity, toolOutputs)))
      }
      this.importLegacyAgents(key, agents)
      this.db.prepare("INSERT INTO workspace_migrations VALUES ('legacy-history-stage')").run()
    })
    if (this.db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
      throw new ServiceError(409, '无法封存旧版历史候选')
    }
  }

  beginLegacyBatch() {
    this.atomic(() => {
      if (this.owner || this.db.prepare("SELECT 1 FROM workspace_migrations WHERE id IN ('host-workspace','legacy-history-stage')").get()
        || this.db.prepare('SELECT 1 FROM sessions LIMIT 1').get()) throw new ServiceError(409, '只能在新建隔离数据目录写入候选')
      this.db.exec(`DELETE FROM folders WHERE id='default';
        CREATE TABLE legacy_message_ids (
          session TEXT NOT NULL REFERENCES sessions(key), legacy_id TEXT NOT NULL,
          message TEXT NOT NULL UNIQUE REFERENCES messages(id), PRIMARY KEY(session,legacy_id)
        );
        CREATE TABLE legacy_batch_evidence (sha256 TEXT PRIMARY KEY);
        CREATE TABLE legacy_comment_ids (id TEXT PRIMARY KEY,legacy_id TEXT NOT NULL);
        CREATE TABLE legacy_queue_comment_ids (id TEXT PRIMARY KEY,legacy_id TEXT NOT NULL);
        CREATE TABLE legacy_outbox_state (session TEXT PRIMARY KEY REFERENCES sessions(key), data TEXT NOT NULL);
        CREATE TABLE legacy_outbox_items (
          item TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, data TEXT NOT NULL, receipt_request TEXT
        );
        CREATE TABLE legacy_receipt_sessions (session TEXT PRIMARY KEY REFERENCES sessions(key));
        CREATE TABLE legacy_submission_keys (id TEXT NOT NULL, session TEXT NOT NULL REFERENCES sessions(key),
          source TEXT NOT NULL, delivered INTEGER, PRIMARY KEY(id,session,source));
        CREATE TABLE legacy_turn_checkpoints (session TEXT PRIMARY KEY REFERENCES sessions(key), data TEXT NOT NULL);
        CREATE TABLE legacy_supplier_sessions (session TEXT PRIMARY KEY REFERENCES sessions(key), data TEXT NOT NULL);
        INSERT INTO workspace_migrations VALUES ('legacy-history-stage');`)
    })
    const pending = new Map<string, { parent: string | null; folder: string; archived: boolean }>()
    const folders = new Map<string, string>()
    let sealed = false
    const folderEntry = (id: string, ai: Harness, folder?: Folder) => ({
      name: folder?.name ?? id, harness: folder?.harness ?? ai, sort: folder?.sort,
      color: folder?.color ?? '#6e8099', cwd: folder?.cwd, model: folder?.model, effort: folder?.effort, source: folder?.source,
      preferredHarness: folder?.preferredHarness, displayLimit: folder?.displayLimit, runtimeDefaults: folder?.runtimeDefaults,
      supplierDefaults: folder?.supplierDefaults, permissionDefaults: folder?.permissionDefaults,
    })
    const insertFolder = (id: string, entry: ReturnType<typeof folderEntry>) => {
      this.ensureFolder(id, entry.name, entry.harness, entry.color)
      if (entry.source) this.folderSources.save(id, entry.source)
      this.folderLayout.create(id, folders.size, entry.sort ?? 'created-asc')
      if (entry.cwd) this.saveFolderDirectory(id, entry.cwd)
      if (entry.model) this.saveModel('folder', id, entry.model)
      if (entry.effort) this.saveEffort('folder', id, entry.effort)
      this.importFolderDefaults(id, entry)
    }
    return {
      addFolder: (folder: Folder) => {
        if (sealed || folders.has(folder.id)) throw new ServiceError(409, '旧版分组重复或候选已封存')
        const entry = folderEntry(folder.id, folder.harness, folder)
        this.atomic(() => insertFolder(folder.id, entry))
        folders.set(folder.id, JSON.stringify(entry))
      },
      installCategories: (items: readonly FeedbackCategory[]) => {
        if (sealed || pending.size) throw new ServiceError(409, '类别须在导入会话前设置')
        this.atomic(() => this.taxonomyCatalog.install(items))
      },
      add: ({ session, folder, messages, agents, comments = [], favorites = [], outbox, receipts, checkpoint, supplierSettings, autoPlan }: LegacyHistoryImport) => {
        if (sealed) throw new ServiceError(409, '批量候选已封存')
        const key = keyOf(session)
        const folderId = session.folder || 'legacy-source'
        if (pending.has(key) || (folder && folder.id !== folderId) || !Number.isFinite(session.updatedAt)) {
          throw new ServiceError(409, '旧版会话目录不一致')
        }
        const entry = folderEntry(folderId, session.ai, folder)
        const encoded = JSON.stringify(entry)
        const known = folders.get(folderId)
        if (known && known !== encoded) throw new ServiceError(409, '旧版分组定义发生冲突')
        this.atomic(() => {
          if (!known) insertFolder(folderId, entry)
          this.db.prepare('INSERT INTO sessions (key,ai,id,folder,name,parent,updated,archived) VALUES (?,?,?,?,?,NULL,?,?)').run(key, session.ai, session.id,
            folderId, session.name, session.updatedAt, Number(session.archived))
          this.saveLegacyPermission(session, session.legacyPermissionMode)
          const model = supplierSettings?.model ?? session.model
          if (model) this.saveModel('session', key, model)
          if (session.effort) this.saveEffort('session', key, session.effort)
          if (supplierSettings) {
            this.saveSessionSupplier(key, supplierSettings.supplier)
            this.db.prepare('INSERT INTO legacy_supplier_sessions VALUES (?,?)').run(key, JSON.stringify(supplierSettings))
            if (supplierSettings.model && supplierSettings.active !== undefined) {
              this.db.prepare('INSERT INTO combination_active VALUES (?,?,?)').run(key, supplierSettings.model, supplierSettings.active)
            }
            if (supplierSettings.model && supplierSettings.pending !== undefined) {
              this.db.prepare('INSERT INTO combination_pending VALUES (?,?,?)').run(key, supplierSettings.model, supplierSettings.pending)
            }
          }
          this.db.prepare('INSERT INTO session_layout VALUES (?,?)').run(key, pending.size)
          if (session.cwd) this.pinWorkingDirectory(session, session.cwd)
          this.insertLegacyMessages(key, messages, comments, favorites)
          this.importLegacyAgents(key, agents)
          if (outbox) this.importLegacyOutbox(key, outbox, receipts)
          if (autoPlan) this.db.prepare('INSERT INTO queue_autoplan(session,generation,settings) VALUES (?,?,?)')
            .run(key, randomUUID(), JSON.stringify(autoPlan))
          if (checkpoint) {
            const { files, ...evidence } = checkpoint
            const continuation: StoredLegacyCheckpoint = { ...evidence, attachments: files.map(file => this.addAttachment(key, file)) }
            this.db.prepare('INSERT INTO legacy_turn_checkpoints VALUES (?,?)').run(key, JSON.stringify(continuation))
          }
          if (receipts) {
            const reserve = this.reserveLegacySubmissions(key, receipts)
            for (const row of outbox?.rows ?? []) if (row.metadata.requestId?.trim()) {
              reserve.run(row.metadata.requestId.trim(), key, 'outbox-current-request', null)
            }
          }
        })
        folders.set(folderId, encoded)
        pending.set(key, { parent: session.parent ? keyOf(session.parent) : null, folder: folderId, archived: session.archived })
      },
      seal: (evidence: string) => {
        if (sealed || !folders.size || !/^[a-f\d]{64}$/.test(evidence)) throw new ServiceError(409, '批量候选为空、已封存或无对账摘要')
        this.atomic(() => {
          const attach = this.db.prepare('UPDATE sessions SET parent=? WHERE key=?')
          for (const [key, entry] of pending) {
            if (!entry.parent) continue
            const visited = new Set([key])
            for (let cursor: string | null = entry.parent; cursor;) {
              const parent = pending.get(cursor)
              if (!parent || parent.folder !== entry.folder || parent.archived !== entry.archived || visited.has(cursor)) {
                throw new ServiceError(409, '旧版会话树缺少父项、跨组或有循环')
              }
              visited.add(cursor)
              cursor = parent.parent
            }
            attach.run(entry.parent, key)
          }
          this.db.prepare('INSERT INTO legacy_batch_evidence VALUES (?)').run(evidence)
        })
        if (this.db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
          throw new ServiceError(409, '无法封存旧版历史候选')
        }
        sealed = true
      },
    }
  }

  legacyMessageId(session: SessionRef, legacyId: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_message_ids'").get()) return undefined
    return this.db.prepare('SELECT message FROM legacy_message_ids WHERE session=? AND legacy_id=?')
      .get(keyOf(session), legacyId)?.message as string | undefined
  }

  legacyBatchEvidence() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_batch_evidence'").get()) return undefined
    return this.db.prepare('SELECT sha256 FROM legacy_batch_evidence').get()?.sha256
  }

  legacyReceiptCoverage() {
    if (!this.hasLegacyReceipts) return false
    return !this.db.prepare(`SELECT 1 FROM sessions s LEFT JOIN legacy_receipt_sessions r ON r.session=s.key
      WHERE r.session IS NULL LIMIT 1`).get()
  }

  static sealLegacyWriteRehearsal(path: string, binding: AclBinding, expectedEvidence: string, nativeTakeover = false,
    sourceSha256?: string, resumeOutbox = false) {
    if (sourceSha256 !== undefined && (!nativeTakeover || !/^[a-f\d]{64}$/.test(sourceSha256))) throw new Error('旧版接管来源摘要无效')
    const db = new DatabaseSync(path)
    try {
      db.exec('BEGIN IMMEDIATE')
      const marker = db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
      if (!marker.get('legacy-history-stage') || !marker.get('host-workspace') || !marker.get(aclMarker(binding)) ||
        marker.get('legacy-write-rehearsal') || marker.get('legacy-hosted-takeover') ||
        db.prepare('SELECT sha256 FROM legacy_batch_evidence').get()?.sha256 !== expectedEvidence) {
        throw new ServiceError(409, '写入演练要求已验封的宿主权限候选')
      }
      if (!db.prepare('SELECT 1 FROM sessions LIMIT 1').get() ||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_receipt_sessions'").get() ||
        db.prepare(`SELECT 1 FROM sessions s LEFT JOIN legacy_receipt_sessions r ON r.session=s.key WHERE r.session IS NULL LIMIT 1`).get()) {
        throw new ServiceError(409, '写入演练要求完整采集所选会话的投递回执')
      }
      if (nativeTakeover) {
        db.exec(goalSchedulingSchema)
        db.exec(sessionTriggerSchema)
        const goalColumns = db.prepare('PRAGMA table_info(goal_wakes)').all().map(row => String(row.name))
        for (const [column, definition] of [
          ['held', 'held INTEGER NOT NULL DEFAULT 0 CHECK(held IN (0,1))'],
          ['native_permission', 'native_permission TEXT'],
          ['approval_actor', 'approval_actor TEXT'],
          ['approval_shared', 'approval_shared INTEGER NOT NULL DEFAULT 0 CHECK(approval_shared IN (0,1))'],
        ] as const) {
          if (!goalColumns.includes(column)) db.exec(`ALTER TABLE goal_wakes ADD COLUMN ${definition}`)
        }
        if (!db.prepare('PRAGMA table_info(queue)').all().some(row => row.name === 'goal')) {
          db.exec('ALTER TABLE queue ADD COLUMN goal INTEGER NOT NULL DEFAULT 0 CHECK(goal IN (0,1))')
        }
      }
      db.prepare('INSERT INTO workspace_migrations VALUES (?)')
        .run(nativeTakeover ? 'legacy-hosted-takeover' : 'legacy-write-rehearsal')
      if (sourceSha256) db.prepare('INSERT INTO workspace_migrations VALUES (?)').run('legacy-hosted-source:' + sourceSha256)
      if (nativeTakeover && sourceSha256 && resumeOutbox) db.prepare('INSERT INTO workspace_migrations VALUES (?)').run('legacy-hosted-outbox-resume')
      const reservations = Number(db.prepare('SELECT COUNT(DISTINCT id) AS total FROM legacy_submission_keys').get()?.total ?? 0)
      db.exec('COMMIT')
      return reservations
    } finally { db.close() }
  }
  hostedTakeoverSourceDigest() {
    const rows = this.db.prepare("SELECT id FROM workspace_migrations WHERE id GLOB 'legacy-hosted-source:*'").all()
    if (!rows.length) return
    const digest = String(rows[0]!.id).slice('legacy-hosted-source:'.length)
    if (rows.length !== 1 || !/^[a-f\d]{64}$/.test(digest)) throw new Error('旧版接管来源摘要无效')
    return digest
  }

  legacyHostedTakeoverSource(binding: AclBinding) {
    const marker = this.db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
    const retained = this.db.prepare("SELECT id FROM workspace_migrations WHERE id GLOB 'takeover-native-backup:*'").all()
    const nativeDigest = retained.length === 1 && String(retained[0]!.id).slice('takeover-native-backup:'.length)
    if (!marker.get('legacy-hosted-takeover') || !marker.get('legacy-history-stage') ||
        !marker.get('host-workspace') || !marker.get(aclMarker(binding)) || !this.hasLegacyReceipts ||
        (retained.length ? !nativeDigest || !/^[a-f\d]{64}$/.test(nativeDigest) : !this.legacyReceiptCoverage())) {
      throw new ServiceError(409, '原生接管候选与封存宿主或投递回执不符')
    }
    if (nativeDigest && this.db.prepare(`SELECT 1 FROM sessions s
      LEFT JOIN legacy_receipt_sessions l ON l.session=s.key LEFT JOIN takeover_native_sessions n ON n.session=s.key
      WHERE (l.session IS NULL)=(n.session IS NULL) LIMIT 1`).get()) {
      throw new ServiceError(409, '原生接管会话来源不完整或重叠')
    }
    if (this.db.prepare(`SELECT 1 FROM queue q LEFT JOIN legacy_outbox_items l ON l.item=q.id
      JOIN legacy_receipt_sessions s ON s.session=q.session
      WHERE l.item IS NULL OR q.state<>'uncertain' OR NOT EXISTS(SELECT 1 FROM queue_pauses p WHERE p.session=q.session) LIMIT 1`).get()) {
      throw new ServiceError(409, '原生接管候选含已变化的队列')
    }
    const outbox = this.hostedOutboxResumePlan()
    return {
      sessions: Number(this.db.prepare('SELECT COUNT(*) AS n FROM legacy_receipt_sessions').get()?.n),
      held: Number(this.db.prepare('SELECT COUNT(*) AS n FROM queue q JOIN legacy_receipt_sessions s ON s.session=q.session').get()?.n),
      reservations: Number(this.db.prepare('SELECT COUNT(DISTINCT id) AS n FROM legacy_submission_keys').get()?.n),
      ...(outbox ? { resumedOutbox: { sessions: outbox.length, items: outbox.reduce((sum, row) => sum + row.items.length, 0) } } : {}),
      ...(nativeDigest ? {
        existingNativeBackupSha256: nativeDigest,
        existingNativeSessions: Number(this.db.prepare('SELECT COUNT(*) AS n FROM takeover_native_sessions').get()?.n),
        existingNativeQueue: Number(this.db.prepare('SELECT COUNT(*) AS n FROM queue q JOIN takeover_native_sessions n ON n.session=q.session').get()?.n),
      } : {}),
    }
  }
  private hostedOutboxResumePlan() {
    const marker = this.db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
    if (!marker.get('legacy-hosted-outbox-resume') || marker.get('legacy-hosted-outbox-resumed')) return
    const candidates = this.db.prepare(`SELECT s.*,o.data FROM sessions s JOIN legacy_outbox_state o ON o.session=s.key
      WHERE s.archived=0 AND json_extract(o.data,'$.sourceStopped')=1
        AND EXISTS(SELECT 1 FROM queue q WHERE q.session=s.key) ORDER BY s.key`).all() as unknown as (SessionRow & { data: string })[]
    const queued = this.db.prepare(`SELECT q.*,l.data AS legacy_outbox FROM queue q
      LEFT JOIN legacy_outbox_items l ON l.item=q.id WHERE q.session=? ORDER BY q.seq`)
    return candidates.flatMap(row => {
      const state = JSON.parse(row.data) as LegacyOutboxState
      if (this.folderSource(row.folder) || state.recovery?.pending || state.activePlan) return []
      const target = { ai: row.ai, id: row.id }
      const items = queued.all(row.key) as unknown as QueuedRow[]
      // Resume an entire queue only when every item is proven. A later
      // pending item must not leapfrog an ambiguous, failed, or special item.
      const proven = items.every(item => {
        if (item.state !== 'uncertain' || !item.legacy_outbox) return false
        const source = JSON.parse(item.legacy_outbox) as NonNullable<QueueItem['legacy']>
        return source.kind === 'message' && source.state === 'pending' && !Object.keys(source.options ?? {}).length &&
          this.sealedLegacyDeliveryEvidence(target, item, true)?.decisions.includes('restore-queue')
      })
      return proven ? [{ session: row.key, paused: state.manualPaused, items }] : []
    })
  }
  private resumeHostedOutbox() {
    const plan = this.hostedOutboxResumePlan()
    if (!plan) return
    for (const { session, paused, items } of plan) {
      for (const item of items) {
        const source = JSON.parse(item.legacy_outbox!) as NonNullable<QueueItem['legacy']>
        this.db.prepare('INSERT INTO legacy_queue_resolutions VALUES (?,?,?)').run(item.id, source.id, source.requestId ?? null)
        this.restoreLegacyQueueItem(session, item, source)
        this.db.prepare('INSERT INTO queue_reconciliations (session,item,decision,actor,note,created) VALUES (?,?,?,?,?,?)')
          .run(session, item.id, 'restore-queue', '', '停写快照和原投递回执确认尚未送达', Date.now())
      }
      if (!paused) this.db.prepare('DELETE FROM queue_pauses WHERE session=?').run(session)
    }
    this.db.prepare('INSERT INTO workspace_migrations VALUES (?)').run('legacy-hosted-outbox-resumed')
  }
  hostedCheckpointSource(target: SessionRef): HostedCheckpointSource {
    if (target.ai !== 'codex' && target.ai !== 'claude-code') throw new Error('此运行器尚无普通会话原生核验适配器')
    const row = this.required(target)
    const { checkpoint, attachments, nativeDocumentText, nativeImageInputs } = this.storedLegacyCheckpoint(target)
    const receipt = checkpoint.outboxId && this.db.prepare(`SELECT delivered FROM legacy_submission_keys
      WHERE session=? AND id=? AND source='outbox'`).get(row.key, checkpoint.outboxId)
    if (row.archived || this.folderSource(row.folder) ||
        (attachments.length ? !(nativeDocumentText || nativeImageInputs?.length) : !checkpoint.prompt.trim()) ||
        !checkpoint.nativeId || checkpoint.nativeId !== target.id || checkpoint.pendingHandoff || checkpoint.retryOriginal ||
        !(checkpoint.delivered || checkpoint.recoveryDelivered) || !receipt || receipt.delivered !== 1) {
      throw new Error('旧版在途会话缺少可核实的原始送达记录：' + row.key)
    }
    if ((checkpoint.options.cwd && checkpoint.options.cwd !== row.cwd) ||
        (checkpoint.options.permission_mode && checkpoint.options.permission_mode !== this.legacyPermissionMode(target))) {
      throw new Error('旧版在途工作目录或权限与迁入会话不符：' + row.key)
    }
    const configured = this.supplier(row.key)
    if (checkpoint.options.resource && !this.legacySupplierSettings(target)) {
      throw new Error('旧版在途会话缺少实际供应映射：' + row.key)
    }
    const model = typeof checkpoint.options.model === 'string' && checkpoint.options.model || this.model('session', row.key)
    const supplier = configured === combinationSupplier && model ? this.combinationActive(target, model) : configured ?? null
    if (supplier === undefined || supplier === combinationSupplier) throw new Error('旧版在途会话缺少实际供应映射：' + row.key)
    const existing = this.db.prepare(`SELECT q.id,q.text,q.attachments,l.data FROM queue q JOIN legacy_outbox_items l ON l.item=q.id
      WHERE q.session=? AND json_extract(l.data,'$.id')=?`).get(row.key, checkpoint.outboxId!)
    const queued = existing && JSON.parse(String(existing.data)) as NonNullable<QueueItem['legacy']> | undefined
    const filesFrom = (refs: string) => this.queuedFiles({ session: row.key, attachments: refs })
    const originalFiles = filesFrom(JSON.stringify(attachments))
    const nativeImages = nativeImageInputs?.map(({ index, path, mime }) => {
      const file = originalFiles[index]
      if (!file) throw new Error('旧版在途图片文件缺失：' + row.key)
      return { path, mime, size: file.bytes.byteLength, sha256: createHash('sha256').update(file.bytes).digest('hex') }
    })
    const sameFile = (file: IncomingFile, original: IncomingFile, generatedImage = false) =>
      (file.name === original.name || (generatedImage && /^image-\d+\.[\w+-]+$/.test(file.name))) &&
      file.type === original.type && Buffer.compare(file.bytes, original.bytes) === 0
    const sameFiles = (files: IncomingFile[]) => files.length === originalFiles.length &&
      files.every((file, index) => sameFile(file, originalFiles[index]!))
    if (existing && (existing.text !== checkpoint.prompt || !sameFiles(filesFrom(String(existing.attachments))) ||
        queued?.kind !== 'message' || queued.steer)) {
      throw new Error('旧版发件箱与在途请求不符：' + row.key)
    }
    const users = this.db.prepare(`SELECT id,seq,attachments FROM messages WHERE session=? AND role='user' AND text IN (?,?) AND created>=?
      ORDER BY seq DESC LIMIT 2`).all(row.key, checkpoint.prompt, nativeDocumentText ?? checkpoint.prompt, checkpoint.startedAt - 999)
    if (users.length > 1) throw new Error('旧版在途请求匹配多条历史消息：' + row.key)
    const user = users[0]
    const historyFiles = user ? filesFrom(String(user.attachments)) : []
    const exactFiles = sameFiles(historyFiles)
    if (historyFiles.length && !exactFiles) {
      // Old history emits documents before images and names transcript images by record number.
      const positions = new Set(nativeImageInputs?.map(image => image.index))
      const historyOrder = [...originalFiles.keys()].filter(index => !positions.has(index)).concat([...positions])
      let cursor = 0
      if (!positions.size || !historyFiles.every(file => {
        const matched = historyOrder.findIndex((index, offset) => offset >= cursor && sameFile(file, originalFiles[index]!, positions.has(index)))
        if (matched < 0) return false
        cursor = matched + 1
        return true
      })) throw new Error('旧版历史消息与在途附件不符：' + row.key)
    }
    return { target, checkpoint, supplier, attachments, nativeDocumentText, nativeImages,
      queuedItem: existing ? String(existing.id) : undefined,
      userMessage: user ? { id: String(user.id), seq: Number(user.seq), replaceAttachments: !exactFiles } : undefined }
  }
  static sealHostedCheckpointProofs(path: string, proofs: readonly HostedCheckpointProof[]) {
    const db = new DatabaseSync(path)
    try {
      db.exec(`BEGIN IMMEDIATE; CREATE TABLE legacy_hosted_checkpoint_proofs (
        session TEXT PRIMARY KEY REFERENCES sessions(key), data TEXT NOT NULL, installed INTEGER NOT NULL DEFAULT 0
      )`)
      const write = db.prepare('INSERT INTO legacy_hosted_checkpoint_proofs (session,data) VALUES (?,?)')
      for (const proof of proofs) write.run(keyOf(proof.target), JSON.stringify(proof))
      db.exec('COMMIT')
    } finally { db.close() }
  }
  hostedCheckpointSeal() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_hosted_checkpoint_proofs'").get()) return
    const rows = this.db.prepare('SELECT data,installed FROM legacy_hosted_checkpoint_proofs ORDER BY session').all()
    if (!rows.length || rows.some(row => row.installed !== 0)) throw new Error('在途会话核验记录已变化')
    return { count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows.map(row => row.data))).digest('hex') }
  }
  private installHostedCheckpoints() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_hosted_checkpoint_proofs'").get()) return
    for (const row of this.db.prepare('SELECT session,data FROM legacy_hosted_checkpoint_proofs WHERE installed=0').all()) {
      const proof = JSON.parse(String(row.data)) as HostedCheckpointProof
      const { checkpoint, supplier, attachments, queuedItem, userMessage } = this.hostedCheckpointSource(proof.target)
      const session = keyOf(proof.target)
      if (row.session !== session || proof.runId !== checkpoint.runId || proof.nativeId !== checkpoint.nativeId || supplier !== proof.supplier) {
        throw new Error('在途原生核验与封存会话不符')
      }
      const id = queuedItem ?? userMessage?.id ??
        'legacy-accepted-' + createHash('sha256').update(JSON.stringify([session, checkpoint.runId])).digest('hex')
      const position = this.db.prepare(`SELECT MIN(COALESCE(p.position,q.seq)) AS first FROM queue q
        LEFT JOIN queue_policy p ON p.item=q.id WHERE q.session=?`).get(session)?.first
      if (queuedItem) {
        this.db.prepare('UPDATE queue SET supplier=? WHERE id=?').run(supplier, id)
        this.db.prepare('DELETE FROM legacy_outbox_items WHERE item=?').run(id)
      } else {
        this.db.prepare("INSERT INTO queue (id,session,text,attachments,state,created,supplier) VALUES (?,?,?,?,'uncertain',?,?)")
          .run(id, session, checkpoint.prompt, JSON.stringify(attachments), checkpoint.startedAt, supplier)
        this.db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(id, session, proof.runId)
      }
      if (userMessage?.replaceAttachments) {
        this.db.prepare('UPDATE messages SET attachments=? WHERE session=? AND id=?')
          .run(JSON.stringify(attachments), session, userMessage.id)
      }
      this.db.prepare(`INSERT INTO queue_policy (item,position) VALUES (?,?) ON CONFLICT(item) DO UPDATE SET
        position=excluded.position,not_before=NULL,token=NULL,editor=NULL,lease_until=NULL`).run(id, Number(position ?? 0) - 1)
      this.db.prepare('INSERT OR IGNORE INTO queue_pauses VALUES (?)').run(session)
      const model = typeof checkpoint.options.model === 'string' && checkpoint.options.model || this.model('session', session) || null
      const effort = typeof checkpoint.options.effort === 'string' && checkpoint.options.effort || null
      if (model || effort) this.db.prepare('INSERT INTO queue_models (item,model,effort) VALUES (?,?,?)').run(id, model, effort)
      const alreadySaved = proof.final !== undefined && userMessage && this.db.prepare(`SELECT 1 FROM messages m
        WHERE m.session=? AND m.role='assistant' AND m.text=? AND m.seq>? AND NOT EXISTS (
          SELECT 1 FROM messages u WHERE u.session=m.session AND u.role='user' AND u.seq>? AND u.seq<m.seq
        ) LIMIT 1`).get(session, proof.final, userMessage.seq, userMessage.seq)
      this.saveNativeAttempt(id, { ...initialAttempt({ nativeId: proof.nativeId }), accepted: true,
        generation: checkpoint.handoffs, hostedCheckpoint: { home: proof.home, user: userMessage?.id,
          finalExists: !!alreadySaved },
        ...(proof.final === undefined ? {} : { final: { text: proof.final, model: model ?? proof.target.ai, nativeId: proof.nativeId } }),
      })
      this.db.prepare('DELETE FROM legacy_turn_checkpoints WHERE session=?').run(session)
      this.db.prepare(`UPDATE legacy_outbox_state SET data=json_remove(json_set(data,'$.failedTurn',json('false'),'$.turnStatus',NULL),'$.recovery')
        WHERE session=?`).run(session)
      this.db.prepare('UPDATE legacy_hosted_checkpoint_proofs SET installed=1 WHERE session=?').run(session)
    }
  }

  hostedGoalSupplier(target: SessionRef): string | null | undefined {
    const row = this.required(target)
    if (target.ai !== 'codex' || !this.db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?').get(row.key)) {
      throw new Error('旧版目标没有已迁入的 Codex 会话')
    }
    return this.hostedThreadSupplier(target, row.key)
  }

  private hostedThreadSupplier(target: SessionRef, key: string) {
    const configured = this.supplier(key)
    if (configured !== combinationSupplier) return configured ?? null
    const model = this.model('session', key)
    return model ? this.combinationActive(target, model) : undefined
  }

  hostedQuietThreadSources(targets: readonly SessionRef[]) {
    const candidate = this.db.prepare(`SELECT 1 FROM legacy_receipt_sessions l WHERE l.session=?
      AND NOT EXISTS(SELECT 1 FROM legacy_turn_checkpoints c WHERE c.session=l.session)
      AND NOT EXISTS(SELECT 1 FROM native_threads t WHERE t.session=l.session)`)
    return targets.filter(target => candidate.get(keyOf(target)))
      .map(target => ({ target, supplier: this.hostedThreadSupplier(target, keyOf(target)) }))
  }

  static sealHostedThreadProof(path: string, proof: HostedThreadProof) {
    const db = new DatabaseSync(path)
    try {
      db.exec(`PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;
        CREATE TABLE legacy_hosted_thread_proof (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
        CREATE TABLE legacy_hosted_thread_installs (session TEXT PRIMARY KEY REFERENCES sessions(key))`)
      const exists = db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?')
      const conflict = db.prepare(`SELECT 1 FROM native_threads t JOIN sessions s ON s.key=t.session
        WHERE t.session=? OR (s.ai=? AND t.native_id=? AND t.supplier IS ?)`)
      const bind = db.prepare('INSERT INTO native_threads(session,native_id,supplier) VALUES (?,?,?)')
      for (const { target, supplier } of proof.bindings) {
        const session = keyOf(target)
        if (!exists.get(session) || conflict.get(session, target.ai, target.id, supplier)) {
          throw new Error('接管的原生历史线程与候选会话重叠或不符：' + session)
        }
        bind.run(session, target.id, supplier)
      }
      db.prepare('INSERT INTO legacy_hosted_thread_proof VALUES (1,?)').run(JSON.stringify(proof))
      db.exec('COMMIT')
    } finally { db.close() }
  }

  hostedThreadProof(): HostedThreadProof | undefined {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_hosted_thread_proof'").get()) return
    const stored = this.db.prepare('SELECT data FROM legacy_hosted_thread_proof WHERE id=1').get()?.data
    if (typeof stored !== 'string') throw new Error('原生历史线程验封证据缺失')
    return JSON.parse(stored) as HostedThreadProof
  }

  hostedThreadInstalled(target: SessionRef) {
    return !!this.db.prepare('SELECT 1 FROM legacy_hosted_thread_installs WHERE session=?').get(keyOf(target))
  }

  markHostedThreadInstalled(target: SessionRef) {
    this.db.prepare('INSERT OR IGNORE INTO legacy_hosted_thread_installs VALUES (?)').run(keyOf(target))
  }

  static sealHostedGoalProof(path: string, proof: HostedGoalProof) {
    const db = new DatabaseSync(path)
    try {
      db.exec(`PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;
        CREATE TABLE legacy_hosted_goal_proof (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)`)
      const exists = db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?')
      const conflict = db.prepare('SELECT 1 FROM native_threads WHERE session=? OR (native_id=? AND supplier IS ?)')
      const bind = db.prepare('INSERT INTO native_threads(session,native_id,supplier) VALUES (?,?,?)')
      const saveCadence = db.prepare('INSERT INTO goal_cadences VALUES (?,?)')
      const insertWake = db.prepare(`INSERT INTO goal_wakes(session,native_id,generation,due,sandbox)
        SELECT key,?,?,?,NULL FROM sessions WHERE key=? AND archived=0`)
      for (const entry of proof.triggers) {
        const target = { ai: entry.ai, id: entry.session_id } as SessionRef
        const { rollback_record: _, ...stored } = entry
        const rule = importedTrigger(target, stored)
        if (!exists.get(keyOf(target)) || db.prepare('SELECT 1 FROM session_triggers WHERE name=?').get(rule.name)) {
          throw new Error('会话触发规则与既有工作区重叠或缺少原会话')
        }
        saveTrigger(db, rule)
      }
      for (const row of proof.bindings) {
        const session = keyOf(row.target)
        const thread = row.goal.threadId
        if (row.target.ai !== 'codex' || (row.thread ? row.thread.target.ai !== 'codex' ||
          row.thread.target.id !== thread || row.thread.home !== row.home || row.thread.supplier !== row.supplier : thread !== row.target.id) ||
          !exists.get(session) || conflict.get(session, thread, row.supplier)) {
          throw new Error('目标所属原生线程与候选会话重叠或不符：' + session)
        }
        bind.run(session, thread, row.supplier)
        if (row.cadenceMs) saveCadence.run(session, row.cadenceMs)
        if (row.goal.status === 'active') {
          insertWake.run(thread, randomUUID(), Date.now() + (row.cadenceMs || goalDelay), session)
        }
      }
      db.prepare('INSERT INTO legacy_hosted_goal_proof VALUES (1,?)').run(JSON.stringify(proof))
      db.exec('COMMIT')
    } finally { db.close() }
  }

  hostedGoalProof(): HostedGoalProof | undefined {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_hosted_goal_proof'").get()) return
    const stored = this.db.prepare('SELECT data FROM legacy_hosted_goal_proof WHERE id=1').get()?.data
    if (typeof stored !== 'string') throw new Error('原生目标验封证据缺失')
    return JSON.parse(stored) as HostedGoalProof
  }

  sessionTriggers(target: SessionRef | undefined, viewer?: Viewer) {
    return this.triggerStore.list(target, viewer)
  }

  private removePendingTrigger(name: string, target?: SessionRef) {
    const row = this.db.prepare(`SELECT q.id,q.session FROM queue q JOIN session_trigger_messages t ON t.item=q.id
      WHERE t.name=? AND q.state='pending' AND NOT EXISTS(SELECT 1 FROM native_attempts WHERE id=q.id)`).get(name)
    const now = Date.now()
    const remove = this.db.prepare('DELETE FROM queue WHERE id=?')
    if (row) {
      this.recordTriggerCancellation(String(row.session), String(row.id), now)
      remove.run(row.id!)
    }
    if (!target || !this.hasLegacyOutbox || !this.nativeTakeover) return
    const session = keyOf(target)
    const imported = this.db.prepare(`SELECT q.*, l.data AS legacy_outbox FROM queue q
      JOIN legacy_outbox_items l ON l.item=q.id WHERE q.session=? AND q.state='uncertain'
      AND (?=json_extract(l.data,'$.options.session_trigger') OR ?=json_extract(l.data,'$.options.maintenance_agent'))`)
      .all(session, name, name) as unknown as QueuedRow[]
    for (const item of imported) {
      const source = JSON.parse(item.legacy_outbox!) as NonNullable<QueueItem['legacy']>
      if (this.legacyDeliveryEvidence(target, item, false)?.checkpoint !== 'undelivered' ||
          !this.recordTriggerCancellation(session, item.id, now, name)) continue
      this.db.prepare('INSERT INTO legacy_queue_resolutions VALUES (?,?,?)').run(item.id, source.id, source.requestId ?? null)
      this.db.prepare('INSERT INTO queue_reconciliations (session,item,decision,actor,note,created) VALUES (?,?,?,?,?,?)')
        .run(session, item.id, 'discard', '', '触发规则取消了未投递队列项', now)
      remove.run(item.id)
    }
  }

  private recordTriggerCancellation(session: string, item: string, now: number, reviewedName?: string) {
    // The queue and its attempt disappear together. Record the proof before either can be deleted.
    return !!this.db.prepare(`INSERT INTO session_trigger_cancellations (item,session,name,text,created,cancelled)
      SELECT q.id,q.session,COALESCE(t.name,?),q.text,q.created,MAX(q.created,?) FROM queue q
      LEFT JOIN session_trigger_messages t ON t.item=q.id
      WHERE q.id=? AND q.session=? AND q.state=? AND COALESCE(t.name,?) IS NOT NULL
      AND q.attachments='[]' AND q.error=''
      AND NOT EXISTS(SELECT 1 FROM native_attempts a WHERE a.id=q.id)
      AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id=q.id)`)
      .run(reviewedName ?? null, now, item, session, reviewedName ? 'uncertain' : 'pending', reviewedName ?? null).changes
  }

  saveSessionTrigger(target: SessionRef, name: string, body: unknown, viewer?: Viewer, now = Date.now() / 1000,
    permission?: TriggerPermission) {
    return this.triggerStore.save(target, name, body, viewer, now, permission)
  }

  removeSessionTrigger(target: SessionRef, name: string, viewer?: Viewer) {
    this.triggerStore.remove(target, name, viewer)
  }

  planSessionTrigger(target: SessionRef, name: string, at: unknown, revision: unknown, viewer?: Viewer) {
    return this.triggerStore.plan(target, name, at, revision, viewer)
  }

  private enqueueSessionTrigger(rule: SessionTrigger, now: number, reason?: string, observed = false) {
    const target = { ai: rule.ai, id: rule.session_id }
    const session = keyOf(target)
    const alreadyQueued = this.db.prepare('SELECT 1 FROM session_trigger_messages WHERE name=?').get(rule.name)
    const legacyQueued = this.hasLegacyOutbox && this.db.prepare(`SELECT 1 FROM queue q JOIN legacy_outbox_items l ON l.item=q.id
      WHERE q.session=? AND (?=json_extract(l.data,'$.options.session_trigger') OR ?=json_extract(l.data,'$.options.maintenance_agent'))`)
      .get(session, rule.name, rule.name)
    if (alreadyQueued || legacyQueued) return 'already_queued'
    const id = reason === undefined && rule.next_time !== null
      ? 'trigger-' + createHash('sha256').update(JSON.stringify([rule.name, session, rule.next_time])).digest('hex')
      : randomUUID()
    if (this.db.prepare('SELECT 1 FROM receipts WHERE id=?').get(id)) return 'already_queued'
    const text = triggerText(rule, reason)
    // 规则可能长期保存：仅当会话当前权限仍是保存时的原生档位才沿用，避免权限变更后越权。
    const nativePermission = rule.native_permission && rule.approval_actor &&
      this.legacyPermissionMode(target) === rule.native_permission ? rule.native_permission : null
    this.db.prepare(`INSERT INTO queue (id,session,text,attachments,state,created,sandbox,approval_actor,approval_shared,native_permission)
      VALUES (?,?,?,'[]','pending',?,?,?,?,?)`)
      .run(id, session, text, Math.round(now * 1000), null, nativePermission ? rule.approval_actor ?? null : null,
        Number(!!nativePermission && !!rule.approval_shared), nativePermission)
    this.db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(id, session, triggerReceiptPrefix + ':' + rule.name)
    this.db.prepare('INSERT INTO session_trigger_messages VALUES (?,?)').run(id, rule.name)
    saveTrigger(this.db, { ...rule, revision: rule.revision + 1, owner: 'queued',
      next_time: ['once', 'idle'].includes(rule.schedule.kind) ? null : triggerDeadline(rule.schedule, now),
      last_triggered_at: now, last_reason: reason ?? text,
      ...(observed ? { observed_error: { reason, queued_at: now } } : {}) })
    this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(Math.round(now * 1000), session)
    return 'queued'
  }

  wakeSessionTrigger(target: SessionRef, name: string, reason: unknown, viewer?: Viewer, now = Date.now() / 1000) {
    return this.triggerStore.wake(target, name, reason, viewer, now)
  }

  suspendSessionTriggers(target: SessionRef) {
    this.triggerStore.suspend(target)
  }

  tickSessionTriggers(nowMs: number, available: (target: SessionRef) => boolean,
    observe?: (name: string) => { due: number; facts?: TriggerObservation }) {
    return this.triggerStore.tick(nowMs, available, observe)
  }

  static legacyHostedTakeoverActivated(path: string, binding: AclBinding) {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const marker = db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
      if (!marker.get('legacy-hosted-takeover') || !marker.get(aclMarker(binding))) {
        throw new ServiceError(409, '原生接管候选与运行宿主不符')
      }
      return !!marker.get('legacy-hosted-takeover-started')
    } finally { db.close() }
  }

  static activateLegacyHostedTakeover(path: string, binding: AclBinding, evidence: string) {
    const db = new DatabaseSync(path)
    try {
      db.exec('BEGIN IMMEDIATE')
      const marker = db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
      if (!marker.get('legacy-hosted-takeover') || !marker.get(aclMarker(binding)) ||
          db.prepare('SELECT sha256 FROM legacy_batch_evidence').get()?.sha256 !== evidence) {
        throw new ServiceError(409, '原生接管候选与运行宿主不符')
      }
      db.prepare("INSERT INTO workspace_migrations VALUES ('legacy-hosted-takeover-started')").run()
      db.exec('COMMIT')
    } finally { db.close() }
  }

  private preventLegacyReplay(id: string, viewer?: Viewer) {
    if (!this.hasLegacyReceipts) return
    const matches = this.db.prepare(`SELECT DISTINCT s.folder FROM legacy_submission_keys r JOIN sessions s ON s.key=r.session
      WHERE r.id=?`).all(id)
    if (!matches.length) return
    if (!matches.some(row => this.sharing.role(String(row.folder), viewer))) throw new ServiceError(404, '会话不存在')
    throw new ServiceError(409, '此编号已有旧版投递回执，不能作为新请求提交')
  }

  legacyBrowserSubmission(target: SessionRef, id: string, viewer: Viewer) {
    const session = this.required(target)
    this.requireSessionRole(target, 'read', viewer)
    const migrated = this.hasLegacyReceipts && !!this.db.prepare(
      "SELECT 1 FROM legacy_submission_keys WHERE session=? AND source='outbox' AND id=?",
    ).get(session.key, id)
    const accepted = migrated || !!this.db.prepare('SELECT 1 FROM receipts WHERE session=? AND id=?').get(session.key, id)
    if (!accepted) this.authorizeSubmission(target, viewer, session.archived ? true : undefined)
    return { accepted, archived: !!session.archived }
  }

  legacyBrowserDraftReceipt(draft: SessionRef, id: string, viewer: Viewer): SessionRef | null {
    const migrated = this.hasLegacyReceipts ? this.db.prepare(`SELECT DISTINCT s.ai,s.id FROM legacy_submission_keys r
      JOIN sessions s ON s.key=r.session WHERE r.source='chat' AND r.id=? AND s.ai=?`).all(id, draft.ai) : []
    if (migrated.length > 1) throw new ServiceError(409, '旧版首条消息关联多个会话，须核对')
    const target = migrated[0] ? { ai: draft.ai, id: String(migrated[0].id) } :
      this.db.prepare('SELECT 1 FROM receipts WHERE session=? AND id=?').get(keyOf(draft), id) ? draft : null
    if (target) this.requireSessionRole(target, 'read', viewer)
    return target
  }

  private importLegacyOutbox(session: string, outbox: NonNullable<LegacyHistoryImport['outbox']>, receipts: LegacyHistoryImport['receipts']) {
    this.db.prepare('INSERT INTO legacy_outbox_state VALUES (?,?)').run(session, JSON.stringify(outbox.state))
    if (outbox.rows.length || outbox.state.manualPaused) this.db.prepare('INSERT INTO queue_pauses VALUES (?)').run(session)
    const queue = this.db.prepare("INSERT INTO queue (id,session,text,attachments,state,error,created) VALUES (?,?,?,?,'uncertain',?,?)")
    const policy = this.db.prepare('INSERT INTO queue_policy (item,not_before) VALUES (?,?)')
    const metadata = this.db.prepare('INSERT INTO legacy_outbox_items VALUES (?,?,?)')
    const receiptRequests = new Map(receipts?.filter(receipt => receipt.source === 'outbox').map(receipt => [receipt.id, receipt.requestId]))
    const receipt = this.db.prepare('INSERT INTO receipts VALUES (?,?,?)')
    for (const row of outbox.rows) {
      const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
      const fingerprint = digest([session, row.metadata.id])
      const id = 'legacy-queue-' + fingerprint
      const attachments = row.files.map(file => this.addAttachment(session, file))
      queue.run(id, session, row.text, JSON.stringify(attachments), row.error ?? '', row.createdAt)
      policy.run(id, row.notBefore ?? null)
      metadata.run(id, JSON.stringify(row.metadata), receiptRequests.get(row.metadata.id) ?? null)
      receipt.run(id, session, fingerprint)
      const control = legacyQueueControl(row.metadata, row.controlSupplier)
      if (control) this.persistQueueControl(id, control)
      for (const comment of row.comments) {
        const commentId = 'legacy-comment-' + digest([id, comment.id])
        this.comments.importQueued(session, id, { ...comment, id: commentId })
        this.db.prepare('INSERT INTO legacy_queue_comment_ids VALUES (?,?)').run(commentId, comment.id)
      }
    }
  }
  legacyControlSuppliers(target: SessionRef): Record<string, string | null> {
    if (!this.hasControlRuntime || !this.hasLegacyOutbox) return {}
    const rows = this.db.prepare(`SELECT json_extract(l.data,'$.id') AS id,json_extract(c.runtime,'$.supplier') AS supplier
      FROM queue q JOIN queue_controls c ON c.item=q.id JOIN legacy_outbox_items l ON l.item=q.id
      WHERE q.session=? AND json_type(c.runtime,'$.supplier') IS NOT NULL ORDER BY q.seq`).all(keyOf(target))
    return Object.fromEntries(rows.map(row => [String(row.id), row.supplier as string | null]))
  }

  static sealLegacyAcl(path: string, binding: AclBinding, expectedEvidence: string,
    folders: readonly { id: string; owner: string; grants: FolderGrants; source?: Folder['source']; legacyDefault?: boolean }[],
    privateDocuments: LegacyDocumentGroup[] = [], privateCards?: { groups: LegacyPersonalGroup[]; sourceSha256?: string },
    accounts?: ReadonlyMap<string, string>, privateScopeSeal?: { documents?: string; cards?: string }) {
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
      const marker = db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
      if (!marker.get('legacy-history-stage') || marker.get('host-workspace') ||
        db.prepare('SELECT sha256 FROM legacy_batch_evidence').get()?.sha256 !== expectedEvidence ||
        db.prepare('SELECT 1 FROM folder_sharing LIMIT 1').get()) {
        throw new ServiceError(409, '要求未接入宿主的已封存批量候选')
      }
      if (db.prepare('SELECT 1 FROM queue LIMIT 1').get() &&
        (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_outbox_items'").get() ||
          db.prepare(`SELECT 1 FROM queue q LEFT JOIN legacy_outbox_items i ON i.item=q.id
            LEFT JOIN queue_pauses p ON p.session=q.session LEFT JOIN legacy_outbox_state s ON s.session=q.session
            WHERE q.state<>'uncertain' OR i.item IS NULL OR p.session IS NULL OR s.session IS NULL LIMIT 1`).get())) {
        throw new ServiceError(409, '批量候选存在未经隔离的队列')
      }
      const stored = new Set(db.prepare('SELECT id FROM folders').all().map(row => row.id))
      db.exec(FolderAccess.schema)
      const sharing = new FolderAccess(db)
      db.exec(folderSourcesSchema)
      const sources = new FolderSourceStore(db, true)
      for (const folder of folders) {
        if (!stored.delete(folder.id)) throw new ServiceError(409, '权限清单与候选分组不一致')
        if (folder.legacyDefault && (binding.issuer !== 'codeyun' || Object.values(folder.grants).some(members => members.length))) {
          throw new ServiceError(409, '默认权限只能迁入匹配宿主且名单为空的分组')
        }
        const existing = sources.source(folder.id)
        if (existing !== undefined && existing !== folder.source) throw new ServiceError(409, '权限清单与旧版分组来源不一致')
        if (!existing && folder.source) sources.save(folder.id, folder.source)
        sharing.install(folder.id, folder.owner, folder.grants, folder.legacyDefault)
      }
      if (stored.size) throw new ServiceError(409, '权限清单未覆盖候选分组')
      if (privateDocuments.length) {
        const records = new SessionDocuments(db)
        if (records.count()) throw new ServiceError(409, '批量候选已有私人文件引用')
        for (const group of privateDocuments) for (const item of group.items) records.save(keyOf(group.session), group.owner, item)
      }
      if (privateCards?.groups.length) {
        if (db.prepare('SELECT 1 FROM personal_cards LIMIT 1').get()) throw new ServiceError(409, '批量候选已有私人卡片')
        db.exec(`CREATE TABLE legacy_excerpt_keys (owner TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,
          legacy_id TEXT NOT NULL,role TEXT NOT NULL,PRIMARY KEY(owner,session,id))`)
        const saveExcerptKey = db.prepare('INSERT INTO legacy_excerpt_keys VALUES (?,?,?,?,?)')
        const sessionExists = db.prepare('SELECT 1 FROM sessions WHERE key=?')
        const findSource = db.prepare('SELECT role FROM messages WHERE session=? AND id=?')
        const insert = db.prepare('INSERT INTO personal_cards VALUES (?,?,?,?,?,?)')
        for (const group of privateCards.groups) {
          const session = keyOf(group.session)
          if (!sessionExists.get(session)) throw new ServiceError(409, '私人卡片所引用的会话不存在')
          for (const [index, card] of group.cards.entries()) {
            const id = card.kind === 'excerpt' ? legacyMessageKey(session, card.id) : card.id
            if (card.kind === 'excerpt') {
              const message = findSource.get(session, id)
              if (message && message.role !== card.role) throw new ServiceError(409, '旧版摘录角色与原消息不一致')
              saveExcerptKey.run(group.owner, session, id, card.id, card.role)
            }
            // The old endpoints return saved order without card timestamps.
            insert.run(group.owner, session, card.kind, id, card.text, group.cards.length - index)
          }
        }
      }
      const save = db.prepare('INSERT INTO workspace_migrations VALUES (?)')
      if (accounts?.size) {
        db.exec('CREATE TABLE legacy_account_map (source TEXT PRIMARY KEY,target TEXT NOT NULL UNIQUE)')
        const insertAccount = db.prepare('INSERT INTO legacy_account_map VALUES (?,?)')
        for (const [source, target] of accounts) insertAccount.run(source, target)
      }
      save.run('host-workspace')
      save.run(aclMarker(binding))
      if (privateCards?.sourceSha256) save.run('legacy-private-cards:' + privateCards.sourceSha256)
      if (privateScopeSeal?.documents) save.run('legacy-private-scope:documents:' + privateScopeSeal.documents)
      if (privateScopeSeal?.cards) save.run('legacy-private-scope:cards:' + privateScopeSeal.cards)
      db.exec('COMMIT')
    } finally { db.close() }
  }
  private activeFolder(id: string): FolderRow | undefined {
    return this.db.prepare(`SELECT f.*, COALESCE(l.sort,'created-asc') AS sort FROM folders f
      LEFT JOIN folder_layout l ON l.folder=f.id WHERE f.id=? AND COALESCE(l.removed,0)=0`).get(id) as unknown as FolderRow | undefined
  }
  requireFolderRole(folder: string, minimum: FolderRole, viewer?: Viewer) {
    const granted = this.sharing.role(folder, viewer)
    const role = granted && this.folderSource(folder) ? 'read' : granted
    if (!role) throw new ServiceError(404, '分组或会话不存在')
    if (folderRoles.indexOf(role) > folderRoles.indexOf(minimum)) throw new ServiceError(403, '没有此分组的操作权限')
    return role
  }
  folderSource(folder: string) {
    return this.folderSources.source(folder)
  }
  requireSessionRole(target: SessionRef, minimum: FolderRole, viewer?: Viewer) {
    const row = this.required(target)
    return this.requireFolderRole(row.folder, minimum, viewer)
  }
  private archiveDestination(row: SessionRow, viewer?: Viewer) {
    const source = this.folderSource(row.folder)
    const access = this.sharing.role(row.folder, viewer)
    if (!row.archived || !access) return undefined
    if (source !== 'archive' || !this.hasLegacyReceipts ||
        !this.db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?').get(row.key)) return undefined
    const folders = this.db.prepare(`SELECT f.id FROM folders f LEFT JOIN folder_layout l ON l.folder=f.id
      LEFT JOIN folder_sources s ON s.folder=f.id WHERE COALESCE(l.removed,0)=0 AND s.source IS NULL
      ORDER BY l.rank IS NULL,l.rank,f.rowid`).iterate()
    for (const { id } of folders) {
      const folder = String(id)
      const role = this.sharing.role(folder, viewer)
      if (role === 'manage' || role === 'edit') return folder
    }
  }
  canReopenArchive(target: SessionRef, viewer?: Viewer) {
    if (this.nativeTakeover && this.importedPeerHistory(target.id) && this.isPeerTaskWorkspace(target)) return false
    return this.archiveDestination(this.required(target), viewer) !== undefined
  }
  authorizeSubmission(target: SessionRef, viewer?: Viewer, reopenArchived?: true) {
    const row = this.required(target)
    if (this.nativeTakeover && this.importedPeerHistory(target.id) && this.isPeerTaskWorkspace(target)) {
      this.requireFolderRole(row.folder, 'read', viewer)
      throw new ServiceError(409, '旧节点任务保留原历史，接续尚未放行')
    }
    if (!row.archived || this.webSessionFolder(row)) {
      this.requireFolderRole(row.folder, 'edit', viewer)
      this.requireRenewalIdle(row.key)
      if (this.isProvisionalRenewal(target)) throw new ServiceError(404, '会话不存在')
      return row.folder
    }
    this.requireFolderRole(row.folder, 'read', viewer)
    const folder = reopenArchived && this.archiveDestination(row, viewer)
    if (!folder) throw new ServiceError(403, '没有可继续此归档会话的编辑分组')
    return folder
  }
  private webSessionFolder(row: SessionRow) {
    return !this.folderSource(row.folder) && !!this.activeFolder(row.folder)
  }
  runtimeAvailable(target: SessionRef) {
    const row = this.required(target)
    return !row.archived || this.webSessionFolder(row)
  }
  assistantReply(target: SessionRef, message: string, viewer?: Viewer) {
    this.requireSessionRole(target, 'read', viewer)
    const row = this.db.prepare("SELECT text FROM messages WHERE session=? AND id=? AND role='assistant'").get(keyOf(target), message)
    if (typeof row?.text !== 'string') throw new ServiceError(404, '未找到已保存的助手消息')
    return row.text
  }
  canReadSession(target: SessionRef, viewer: Viewer) {
    const row = this.db.prepare('SELECT folder FROM sessions WHERE key=?').get(keyOf(target))
    return typeof row?.folder === 'string' && !this.isProvisionalRenewal(target) && !!this.sharing.role(row.folder, viewer)
  }
  folderPermissions(folder: string, viewer?: Viewer) {
    if (!this.activeFolder(folder)) throw new ServiceError(404, '分组不存在')
    this.requireFolderRole(folder, 'manage', viewer)
    return { id: folder, owner: this.sharing.owner(folder), permissions: this.sharing.read(folder) }
  }
  private approvalFolder(folder: string) {
    if (!this.activeFolder(folder) || this.folderSource(folder)) return undefined
    const owner = this.sharing.owner(folder)
    const shared = this.sharing.legacyDefault(folder) ||
      Object.values(this.sharing.read(folder)).some(members => members.some(member => member !== owner))
    return { owner, shared }
  }
  hostApprovalScope(folder: string, viewer: Viewer) {
    if (!viewer.superuser) return undefined
    const access = this.approvalFolder(folder)
    if (access?.shared) return 'shared'
    if (access?.owner === viewer.id) return 'private'
  }
  /** 审批归属在提交时确定；之后移组或调整分组权限都不改变本次决定权。 */
  canDecideHostedApproval(viewer: Viewer | undefined, actor: string | undefined, shared: boolean) {
    if (!viewer || !actor) return false
    return shared || (viewer.superuser && viewer.id === actor)
  }
  private pendingApprovalInFolder(folder: string, privateOnly = false) {
    return this.db.prepare(`SELECT 1 FROM queue q JOIN sessions s ON q.session=s.key
      WHERE s.folder=? AND q.approval_actor IS NOT NULL AND (?=0 OR q.approval_shared=0) LIMIT 1`).get(folder, Number(privateOnly))
  }
  replaceFolderPermissions(folder: string, grants: FolderGrants, viewer?: Viewer) {
    return this.atomic(() => {
      const { owner } = this.folderPermissions(folder, viewer)
      if ((grants.manage[0] !== owner || Object.values(grants).some(members => members.some(member => member !== owner)))
        && this.pendingApprovalInFolder(folder, true)) throw new ServiceError(409, '工具审批任务结束后才能共享分组')
      return this.sharing.replace(folder, grants)
    })
  }
  createFolder(name: string, harness: Harness, viewer?: Viewer, model?: string | null, cwd?: string | null, effort?: string | null,
    catalog?: RuntimeModels, supplier?: FolderSupplierSetting, permissionMode?: string | null): Folder {
    const colors: Record<Harness, string> = { codex: '#5082d9', 'claude-code': '#9b6cbd', dsh: '#438676' }
    const id = randomUUID()
    const color = colors[harness]
    return this.atomic(() => {
      this.ensureFolder(id, name, harness, color)
      this.saveRuntimeOptions('folder', id, { model, effort }, catalog)
      if (supplier) this.folderDefaults.saveSupplier(id, harness, supplier)
      if (permissionMode) this.folderDefaults.savePermission(id, harness, permissionMode)
      if (cwd) this.saveFolderDirectory(id, cwd)
      if (viewer) this.sharing.replace(id, { manage: [viewer.id], edit: [], read: [] })
      return { id, name, harness, color, writable: true, sort: 'created-asc', permission: 'manage', owner: viewer?.id,
        model: model ?? undefined, cwd: cwd ?? undefined, effort: effort ?? undefined,
        supplierDefaults: supplier ? { [harness]: supplier } : undefined,
        permissionDefaults: permissionMode ? { [harness]: permissionMode } : undefined }
    })
  }
  updateFolder(id: string, name?: string, sort?: FolderSort, model?: string | null, cwd?: string | null, effort?: string | null,
    catalog?: RuntimeModels, options?: Omit<FolderUpdateOptions, 'supplier'> & { supplier?: FolderSupplierSetting }) {
    return this.atomic(() => {
      const folder = this.activeFolder(id)
      if (!folder) throw new ServiceError(404, '分组不存在')
      const ai = options?.runtime ?? folder.harness
      if (options?.supplier) {
        const previous = this.folderDefaults.runtime(id, ai, folder.harness)
        if (model === undefined && previous.model && catalog && !catalog.models.includes(previous.model)) model = null
        if (effort === undefined && previous.effort && catalog &&
          !effortLevels(catalog, model === undefined ? previous.model : model).includes(previous.effort)) effort = null
        this.folderDefaults.saveSupplier(id, ai, options.supplier)
      }
      if (name !== undefined) this.db.prepare('UPDATE folders SET name=? WHERE id=?').run(name, id)
      if (sort) this.folderLayout.sort(id, sort)
      if (model !== undefined || effort !== undefined) {
        if (ai !== folder.harness) this.folderDefaults.saveRuntime(id, ai, { model, effort }, catalog)
        else this.saveRuntimeOptions('folder', id, { model, effort }, catalog)
      }
      if (cwd !== undefined) this.saveFolderDirectory(id, cwd)
      if (options) this.folderSidebar.save(id, options)
      if (options?.permissionMode !== undefined) this.folderDefaults.savePermission(id, ai, options.permissionMode)
    })
  }
  private importFolderDefaults(id: string, entry: Pick<Folder, 'preferredHarness' | 'displayLimit' | 'runtimeDefaults' | 'supplierDefaults' | 'permissionDefaults'>) {
    this.folderSidebar.save(id, entry)
    for (const ai of harnesses) {
      const defaults = entry.runtimeDefaults?.[ai]
      if (defaults) this.folderDefaults.saveRuntime(id, ai, defaults)
      const supplier = entry.supplierDefaults?.[ai]
      if (supplier) this.folderDefaults.saveSupplier(id, ai, supplier)
      const permission = entry.permissionDefaults?.[ai]
      if (permission) this.folderDefaults.savePermission(id, ai, permission)
    }
  }
  folderSupplierSetting(id: string, ai: Harness): FolderSupplierSetting | undefined {
    return this.folderDefaults.supplier(id, ai)
  }
  installLegacyFolderDefaults(proof: LegacyFolderRepair) {
    return this.atomic(() => {
      if (!this.nativeTakeover || this.legacyBatchEvidence() !== proof.batchEvidence) {
        throw new ServiceError(409, '分组补迁凭据与当前原生接管批次不一致')
      }
      const prefix = 'legacy-folder-defaults-repair:'
      const marker = prefix + proof.sha256
      const installed = this.db.prepare('SELECT id FROM workspace_migrations WHERE id LIKE ?').get(prefix + '%')?.id
      if (installed === marker) return { updated: 0, alreadyApplied: true }
      if (installed) throw new ServiceError(409, '当前工作区已使用另一份分组补迁凭据')
      const saveProof = this.db.prepare('INSERT INTO legacy_folder_defaults_proof VALUES (?,?)')
      let updated = 0
      for (const { id, harness, ...defaults } of proof.folders) {
        const existing = this.db.prepare('SELECT harness FROM folders WHERE id=?').get(id)
        if (!existing || existing.harness !== harness || this.folderSource(id)) {
          throw new ServiceError(409, '旧版分组身份与当前工作区不一致：' + id)
        }
        saveProof.run(id, JSON.stringify(defaults))
        if (this.activeFolder(id) && this.fillMissingFolderDefaults(id, defaults)) updated++
      }
      this.db.prepare('INSERT INTO workspace_migrations VALUES (?)').run(marker)
      return { updated, alreadyApplied: false }
    })
  }
  private fillMissingFolderDefaults(id: string, defaults: LegacyFolderDefaults) {
    const previous = this.folderSidebar.settings(id)
    const missing: LegacyFolderDefaults = {
      preferredHarness: previous?.preferredHarness == null ? defaults.preferredHarness : undefined,
      displayLimit: previous?.displayLimit == null ? defaults.displayLimit : undefined,
    }
    let updated = missing.preferredHarness !== undefined || missing.displayLimit !== undefined
    this.folderSidebar.save(id, missing)
    for (const ai of harnesses) {
      const runtime = defaults.runtimeDefaults?.[ai], supplier = defaults.supplierDefaults?.[ai], permission = defaults.permissionDefaults?.[ai]
      if (runtime && !this.folderDefaults.hasRuntime(id, ai)) {
        this.folderDefaults.saveRuntime(id, ai, runtime)
        updated = true
      }
      if (supplier && !this.folderSupplierSetting(id, ai)) {
        this.folderDefaults.saveSupplier(id, ai, supplier)
        updated = true
      }
      if (permission && this.folderDefaults.permission(id, ai) === undefined) {
        this.folderDefaults.savePermission(id, ai, permission)
        updated = true
      }
    }
    return updated
  }
  legacyFolderDefaultsProof(): ReadonlyMap<string, LegacyFolderDefaults> {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_folder_defaults_proof'").get()) return new Map()
    return new Map(this.db.prepare('SELECT folder,defaults FROM legacy_folder_defaults_proof').all().map(row =>
      [String(row.folder), JSON.parse(String(row.defaults)) as Omit<RepairFolder, 'id' | 'harness'>]))
  }
  folderHarness(id: string) {
    const folder = this.activeFolder(id)
    if (!folder) throw new ServiceError(404, '分组不存在')
    return folder.harness
  }
  private model(scope: 'folder' | 'session', id: string): string | undefined {
    if (!this.hasModels) return undefined
    return this.db.prepare(`SELECT model FROM ${scope}_models WHERE ${scope}=?`).get(id)?.model as string | undefined
  }
  private saveModel(scope: 'folder' | 'session', id: string, model: string | null) {
    if (model === null) this.db.prepare(`DELETE FROM ${scope}_models WHERE ${scope}=?`).run(id)
    else this.db.prepare(`INSERT INTO ${scope}_models VALUES (?,?) ON CONFLICT(${scope}) DO UPDATE SET model=excluded.model`).run(id, model)
  }
  private effort(scope: 'folder' | 'session', id: string): string | undefined {
    if (!this.hasEffortDefaults) return undefined
    return this.db.prepare(`SELECT effort FROM ${scope}_efforts WHERE ${scope}=?`).get(id)?.effort as string | undefined
  }
  private saveEffort(scope: 'folder' | 'session', id: string, effort: string | null) {
    if (effort === null) this.db.prepare(`DELETE FROM ${scope}_efforts WHERE ${scope}=?`).run(id)
    else this.db.prepare(`INSERT INTO ${scope}_efforts VALUES (?,?) ON CONFLICT(${scope}) DO UPDATE SET effort=excluded.effort`).run(id, effort)
  }
  private saveRuntimeOptions(scope: 'folder' | 'session', id: string, options: { model?: string | null; effort?: string | null },
    catalog?: RuntimeModels) {
    const selected = options.model === undefined ? this.model(scope, id) : options.model
    const previous = catalog && options.model !== undefined && options.effort === undefined ? this.effort(scope, id) : undefined
    const effort = this.checkedRuntimeEffort(options, selected, previous, catalog)
    if (options.model !== undefined) this.saveModel(scope, id, options.model)
    if (effort !== undefined) this.saveEffort(scope, id, effort)
  }
  private checkedRuntimeEffort(options: { model?: string | null; effort?: string | null }, model?: string | null,
    previous?: string | null, catalog?: RuntimeModels) {
    if (!catalog) return options.effort
    const levels = effortLevels(catalog, model)
    if (options.effort && !levels.includes(options.effort)) throw new ServiceError(422, '所选模型不支持此思考强度')
    if (options.effort === undefined && options.model !== undefined && previous && !levels.includes(previous)) return null
    return options.effort
  }
  runtimePreferences(ai: Harness, viewer?: Viewer): RuntimePreferences {
    return this.runtimePreferenceStore.preferences(ai, viewer)
  }

  runtimePreferencesImported(ai: Harness, viewer: Viewer) {
    return this.runtimePreferenceStore.imported(ai, viewer)
  }

  importRuntimePreferences(ai: Harness, snapshot: RuntimePreferences, viewer: Viewer) {
    this.runtimePreferenceStore.import(ai, snapshot, viewer)
  }

  rememberRuntimeChoice(ai: Harness, choice: RuntimeChoice, previous?: RuntimeChoice, viewer?: Viewer) {
    this.runtimePreferenceStore.remember(ai, choice, previous, viewer)
  }

  setSessionModel(target: SessionRef, model: string | null, viewer?: Viewer) {
    return this.setSessionOptions(target, { model }, viewer)
  }
  setSessionOptions(target: SessionRef, options: { model?: string | null; effort?: string | null; supplier?: string | null }, viewer?: Viewer, catalog?: RuntimeModels,
    remember?: { choice: RuntimeChoice; previous?: RuntimeChoice }) {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      this.requireRenewalIdle(row.key)
      if (row.archived) throw new ServiceError(409, '会话已经归档')
      let { model } = options
      if (options.supplier !== undefined) {
        const current = this.model('session', row.key)
        if (model === undefined) model = current && catalog?.models.includes(current) ? current : null
        this.saveSessionSupplier(row.key, options.supplier)
      }
      this.saveRuntimeOptions('session', row.key, { model, effort: options.effort }, catalog)
      if (remember) this.runtimePreferenceStore.writeChoice(target.ai, remember.choice, remember.previous, viewer)
      return this.entry(row, viewer)
    })
  }
  sortFolder(id: string, sort: FolderSort) {
    this.atomic(() => {
      if (!this.activeFolder(id)) throw new ServiceError(404, '分组不存在')
      this.folderLayout.sort(id, sort)
    })
  }
  orderFolders(ids: string[], viewer?: Viewer) {
    this.atomic(() => {
      const rows = this.folderLayout.order()
      const given = [...new Set(ids)]
      const known = new Set(rows)
      if (given.some(id => !known.has(id))) throw new ServiceError(409, '分组已变化，请刷新后重试')
      if (viewer) {
        const roles = given.map(id => this.requireFolderRole(id, 'read', viewer))
        if (!roles.includes('manage')) throw new ServiceError(403, '只有分组管理员可以调整顺序')
      }
      const seen = new Set(given)
      this.folderLayout.rank([...given, ...rows.filter(id => !seen.has(id))])
    })
  }
  removeFolder(id: string) {
    this.atomic(() => {
      if (!this.activeFolder(id)) throw new ServiceError(404, '分组不存在')
      if (this.pendingApprovalInFolder(id)) throw new ServiceError(409, '工具审批任务结束后才能删除分组')
      if (this.db.prepare(`SELECT 1 FROM session_renewals r JOIN sessions s ON s.key=r.source
        WHERE r.state='pending' AND s.folder=?`).get(id)) throw new ServiceError(409, '请等组内会话换新完成')
      this.folderLayout.hide(id)
      this.db.prepare('UPDATE sessions SET archived=1 WHERE folder=?').run(id)
    })
  }
  placeSession(target: SessionRef, placement: SessionPlacement, viewer?: Viewer): Session {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      this.requireFolderRole(placement.folder, 'edit', viewer)
      this.requireRenewalIdle(row.key)
      if (row.archived || row.folder !== placement.sourceFolder) throw new ServiceError(409, '会话已归档或移组，请刷新后重试')
      const folder = this.activeFolder(placement.folder)
      if (!folder) throw new ServiceError(409, '目标分组已不存在')
      const parent = placement.parent ? keyOf(placement.parent) : null
      const relative = placement.relative ? keyOf(placement.relative) : null
      const rows = this.db.prepare(`SELECT s.* FROM sessions s LEFT JOIN session_layout l ON l.session=s.key
        WHERE s.archived=0 AND s.folder IN (?,?) ${this.visibleRenewalSessions} ORDER BY l.rank IS NULL,l.rank,s.rowid`)
        .all(row.folder, folder.id) as unknown as SessionRow[]
      const byKey = new Map(rows.map(item => [item.key, item]))
      if (parent && byKey.get(parent)?.folder !== folder.id) throw new ServiceError(409, '父会话不在目标分组')
      const sibling = relative ? byKey.get(relative) : undefined
      if (relative && (!sibling || sibling.key === row.key || sibling.folder !== folder.id || sibling.parent !== parent)) {
        throw new ServiceError(409, '目标会话位置已变化，请刷新后重试')
      }
      if (relative && folder.sort?.startsWith('updated')) throw new ServiceError(409, '按更新时间排序时不能手动调整顺序')
      const visited = new Set([row.key])
      for (let ancestor = parent; ancestor; ancestor = byKey.get(ancestor)?.parent ?? null) {
        if (visited.has(ancestor)) throw new ServiceError(409, '不能把会话挂到自己或自己的子会话下')
        visited.add(ancestor)
      }
      if (folder.id !== row.folder) {
        const branch = `WITH RECURSIVE branch(key) AS (
          SELECT ? UNION SELECT s.key FROM sessions s JOIN branch b ON s.parent=b.key WHERE s.folder=? AND s.archived=0
        )`
        if (this.db.prepare(`${branch} SELECT 1 FROM session_renewals
          WHERE state='pending' AND source IN (SELECT key FROM branch) LIMIT 1`).get(row.key, row.folder)) {
          throw new ServiceError(409, '请等子会话换新完成')
        }
        this.db.prepare(`${branch} UPDATE sessions SET folder=? WHERE key IN (SELECT key FROM branch)`).run(row.key, row.folder, folder.id)
      }
      this.db.prepare('UPDATE sessions SET branch_message=CASE WHEN parent=? THEN branch_message ELSE NULL END,parent=? WHERE key=?').run(parent, parent, row.key)
      const order = rows.filter(item => item.key !== row.key).map(item => item.key)
      const reversed = folder.sort === 'created-desc'
      const index = relative ? order.indexOf(relative) + Number(placement.after !== reversed) : reversed ? 0 : order.length
      order.splice(index, 0, row.key)
      const rank = this.db.prepare(`INSERT INTO session_layout VALUES (?,?) ON CONFLICT(session)
        DO UPDATE SET rank=excluded.rank WHERE rank IS NOT excluded.rank`)
      order.forEach((key, position) => rank.run(key, position))
      return this.entry(this.required(target), viewer)
    })
  }
  private get visibleRenewalSessions() {
    return this.hasSessionRenewals
      ? "AND NOT EXISTS (SELECT 1 FROM session_renewals r WHERE r.successor=s.key AND r.state<>'completed')" : ''
  }
  private renewalPending(session: string) {
    return this.hasSessionRenewals && !!this.db.prepare(
      "SELECT 1 FROM session_renewals WHERE source=? AND state='pending'").get(session)
  }
  private requireRenewalIdle(session: string) {
    if (this.renewalPending(session)) throw new ServiceError(409, '会话正在换新')
  }
  isProvisionalRenewal(target: SessionRef) {
    return this.hasSessionRenewals && !!this.db.prepare(
      "SELECT 1 FROM session_renewals WHERE successor=? AND state<>'completed'").get(keyOf(target))
  }
  renewalTurnSource(turn: string): SessionRef | undefined {
    if (!this.hasSessionRenewals) return
    return this.db.prepare('SELECT s.ai,s.id FROM session_renewals r JOIN sessions s ON s.key=r.source WHERE r.turn=?')
      .get(turn) as SessionRef | undefined
  }
  sessionRenewal(target: SessionRef, viewer?: Viewer, id?: string): SessionRenewal | null {
    this.requireSessionRole(target, 'edit', viewer)
    const row = id
      ? this.db.prepare(`SELECT r.turn,r.state,r.error,s.ai,s.id FROM session_renewals r JOIN sessions s ON s.key=r.successor
        WHERE r.source=? AND r.turn=?`).get(keyOf(target), id)
      : this.db.prepare(`SELECT r.turn,r.state,r.error,s.ai,s.id FROM session_renewals r JOIN sessions s ON s.key=r.successor
        WHERE r.source=? ORDER BY r.rowid DESC LIMIT 1`).get(keyOf(target))
    if (!row) return null
    const turn = String(row.turn)
    if (row.state === 'completed') return { id: turn, state: 'completed', session: { ai: row.ai as Harness, id: String(row.id) } }
    if (row.state === 'failed') return { id: turn, state: 'failed', error: String(row.error) }
    return { id: turn, state: 'pending' }
  }
  startSessionRenewal(target: SessionRef, catalog: RuntimeModels, ownerNativeDefault: string | undefined, viewer?: Viewer): SessionRenewal {
    return this.atomic(() => {
      const source = this.required(target)
      this.requireFolderRole(source.folder, 'edit', viewer)
      const previous = this.sessionRenewal(target, viewer)
      if (previous?.state === 'pending' || (source.archived && previous?.state === 'completed')) return previous
      if (source.archived || this.folderSource(source.folder) || source.ai === 'dsh' || this.isPeerTaskWorkspace(target)) {
        throw new ServiceError(409, '该会话不支持换新')
      }
      if (this.isProvisionalRenewal(target)) throw new ServiceError(404, '会话不存在')
      if (this.db.prepare(`SELECT 1 FROM queue q WHERE q.session=? AND
        (q.state<>'pending' OR q.goal<>0 OR EXISTS (SELECT 1 FROM native_attempts a WHERE a.id=q.id)
          OR EXISTS (SELECT 1 FROM messages m WHERE m.id=q.id)
          OR EXISTS (SELECT 1 FROM queue_policy p WHERE p.item=q.id AND p.lease_until>?))`).get(source.key, Date.now())) {
        throw new ServiceError(409, '请等当前轮次结束，并处理待核对的发件箱消息后再换新')
      }
      const legacyUnsettled = this.nativeTakeover && this.hasLegacyOutbox && this.db.prepare(`SELECT 1 FROM legacy_outbox_state
        WHERE session=? AND (json_extract(data,'$.failedTurn')=1 OR
        COALESCE(json_extract(data,'$.turnStatus'),'completed')<>'completed')`).get(source.key)
      if (legacyUnsettled) throw new ServiceError(409, '请先核对旧版未完成的轮次')
      const messages = `FROM messages WHERE session=? AND role IN ('user','assistant')
        AND trim(text, char(9,10,13,32)) NOT IN ('','继续')`
      const excerpt = `role,substr(trim(text, char(9,10,13,32)),1,${handoffPartCharacters + 1}) AS text`
      const first = this.db.prepare(`SELECT seq,${excerpt} ${messages} AND role='user' ORDER BY seq LIMIT 1`)
        .get(source.key) as (HandoffMessage & { seq: number }) | undefined
      if (!first) throw new ServiceError(409, '没有可交接的会话正文')
      const recent = this.db.prepare(`SELECT ${excerpt} ${messages} AND seq>? ORDER BY seq DESC LIMIT ?`)
        .all(source.key, first.seq, handoffRecentParts + 1) as unknown as HandoffMessage[]
      const nativeId = this.nativeThread(target)?.nativeId
      const { prompt, file } = sessionHandoff({ ...source, nativeId }, first,
        recent.slice(0, handoffRecentParts).reverse(), recent.length > handoffRecentParts)
      const supplier = this.supplier(source.key)
      const model = this.model('session', source.key)
      const pinned = model ?? catalog.defaultModel
      const effort = this.effort('session', source.key)
      if ((pinned && !catalog.models.includes(pinned)) || (effort && !effortLevels(catalog, pinned).includes(effort))) {
        throw new ServiceError(422, '原会话模型或思考强度不可用')
      }
      if (supplier === combinationSupplier && !pinned) throw new ServiceError(422, '请先为原会话选择组合供应模型')
      const stamp = Date.now()
      const id = randomUUID()
      const successor = { ai: source.ai, id: randomUUID() }
      const to = keyOf(successor)
      this.db.prepare('INSERT INTO sessions (key,ai,id,folder,name,parent,updated,archived) VALUES (?,?,?,?,?,NULL,?,0)').run(to, successor.ai, successor.id, source.folder, source.name, stamp)
      if (source.cwd) this.pinWorkingDirectory(successor, source.cwd)
      if (supplier) this.saveSessionSupplier(to, supplier)
      if (model) this.saveModel('session', to, model)
      if (effort) this.saveEffort('session', to, effort)
      const permission = this.legacyPermissionMode(target)
      this.saveLegacyPermission(successor, permission)
      const scope = ownerNativeDefault && viewer && this.hostApprovalScope(source.folder, viewer)
      const nativePermission = ownerNativeDefault && scope && (permission ?? ownerNativeDefault) === ownerNativeDefault
        ? ownerNativeDefault : null
      const files = JSON.stringify([this.addAttachment(to, file)])
      this.db.prepare(`INSERT INTO queue (id,session,text,attachments,state,created,supplier,approval_actor,approval_shared,native_permission)
        VALUES (?,?,?,?,'pending',?,?,?,?,?)`).run(id, to, prompt, files, stamp, supplier ?? null,
        nativePermission ? viewer!.id : null, Number(nativePermission !== null && scope === 'shared'), nativePermission)
      this.db.prepare('INSERT INTO queue_models (item,model,effort) VALUES (?,?,?)').run(id, pinned ?? null, effort ?? null)
      this.db.prepare("INSERT INTO session_renewals (turn,source,successor,state) VALUES (?,?,?,'pending')").run(id, source.key, to)
      return { id, state: 'pending' }
    })
  }
  checkpointNativeAttempt(id: string, attempt: NativeAttempt) {
    this.atomic(() => {
      this.saveNativeAttempt(id, attempt)
      if (attempt.accepted && attempt.nativeId) this.completeSessionRenewal(id, attempt.nativeId)
    })
  }
  private completeSessionRenewal(id: string, nativeId?: string) {
    const pending = this.db.prepare("SELECT source,successor FROM session_renewals WHERE turn=? AND state='pending'").get(id)
    if (!pending) return
    const from = String(pending.source)
    const to = String(pending.successor)
    const source = this.db.prepare('SELECT * FROM sessions WHERE key=?').get(from) as unknown as SessionRow
    if (this.recoverNative && (!nativeId || nativeId === source.id || nativeId === this.nativeThread(source)?.nativeId)) {
      throw new ServiceError(409, '换新未取得不同的原生线程编号')
    }
    const order = this.db.prepare(`SELECT s.key FROM sessions s LEFT JOIN session_layout l ON l.session=s.key
      WHERE s.folder=? AND s.archived=0 ${this.visibleRenewalSessions} ORDER BY l.rank IS NULL,l.rank,s.rowid`)
      .all(source.folder)
    const rank = this.db.prepare(`INSERT INTO session_layout VALUES (?,?) ON CONFLICT(session)
      DO UPDATE SET rank=excluded.rank WHERE rank IS NOT excluded.rank`)
    order.forEach((row, index) => rank.run(row.key === from ? to : row.key!, index))
    this.db.prepare('UPDATE sessions SET name=?,parent=?,pinned=?,branch_message=? WHERE key=?').run(source.name, source.parent, source.pinned ?? 0, source.branch_message ?? null, to)
    this.db.prepare('UPDATE sessions SET parent=? WHERE parent=?').run(to, from)
    this.db.prepare('UPDATE sessions SET archived=1,parent=NULL,pinned=0,branch_message=NULL WHERE key=?').run(from)
    this.db.prepare('DELETE FROM session_layout WHERE session=?').run(from)
    const queued = this.db.prepare('SELECT id,attachments FROM queue WHERE session=?').all(from)
    const moveAttachment = this.db.prepare('UPDATE attachment_owners SET session=? WHERE session=? AND attachment=?')
    const moveReceipt = this.db.prepare('UPDATE receipts SET session=? WHERE session=? AND id=?')
    for (const row of queued) {
      for (const file of JSON.parse(String(row.attachments)) as Attachment[]) moveAttachment.run(to, from, file.id)
      const item = String(row.id)
      moveReceipt.run(to, from, item)
      this.comments.moveQueued(item, from, to, item)
    }
    this.db.prepare('UPDATE queue SET session=? WHERE session=?').run(to, from)
    this.db.prepare('UPDATE queue_interrupt_guides SET session=? WHERE session=?').run(to, from)
    this.db.prepare('UPDATE queue_pauses SET session=? WHERE session=?').run(to, from)
    this.db.prepare('UPDATE queue_autoplan SET session=? WHERE session=?').run(to, from)
    // 换新是同一件事接着做：循环规则随会话搬走，备忘、收录文件和组合供应复制一份，原会话留档仍有记录。
    const successor = this.db.prepare('SELECT ai,id FROM sessions WHERE key=?').get(to) as { ai: Harness; id: string }
    for (const row of this.db.prepare('SELECT data FROM session_triggers WHERE session=?').all(from)) {
      const rule = JSON.parse(String(row.data)) as SessionTrigger
      saveTrigger(this.db, { ...rule, ai: successor.ai, session_id: successor.id })
    }
    this.db.prepare(`INSERT INTO memos (session,id,text,updated) SELECT ?,id,text,updated FROM memos WHERE session=?`)
      .run(to, from)
    this.db.prepare(`INSERT INTO personal_cards (owner,session,kind,id,text,updated)
      SELECT owner,?,kind,id,text,updated FROM personal_cards WHERE session=? AND kind='memo'`).run(to, from)
    this.db.prepare(`INSERT INTO combination_active (session,model,supplier)
      SELECT ?,model,supplier FROM combination_active WHERE session=?`).run(to, from)
    if (SessionDocuments.available(this.db)) {
      this.db.prepare(`INSERT INTO session_documents (session,owner,path,kind,name)
        SELECT ?,owner,path,kind,name FROM session_documents WHERE session=?`).run(to, from)
    }
    this.db.prepare("UPDATE session_renewals SET state='completed' WHERE turn=?").run(id)
  }
  nativeThread(target: SessionRef): { nativeId: string; priorUsage?: MessageUsage; supplier?: string } | undefined {
    const row = this.db.prepare(`SELECT native_id, reported_usage${this.hasThreadSupplier ? ',supplier' : ''}
      FROM native_threads WHERE session=?`).get(keyOf(target))
    if (!row) return undefined
    return { nativeId: row.native_id as string, ...(typeof row.supplier === 'string' ? { supplier: row.supplier } : {}),
      priorUsage: typeof row.reported_usage === 'string'
      ? JSON.parse(row.reported_usage) as MessageUsage : undefined }
  }

  nativeThreadPredecessors(target: SessionRef): { nativeId: string; supplier?: string }[] {
    if (!this.hasThreadPredecessors) return []
    return this.db.prepare('SELECT native_id,supplier FROM native_thread_predecessors WHERE session=? ORDER BY position')
      .all(keyOf(target)).map(row => ({ nativeId: String(row.native_id),
        ...(typeof row.supplier === 'string' ? { supplier: row.supplier } : {}) }))
  }

  activityLineage(target: SessionRef, viewer?: Viewer): SessionRef[] {
    const lineage = [target]
    if (!this.hasSessionRenewals) return lineage
    const source = this.db.prepare(`SELECT s.ai,s.id FROM session_renewals r JOIN sessions s ON s.key=r.source
      WHERE r.successor=? AND r.state='completed'`)
    for (let index = 0; index < 29; index++) {
      const previous = source.get(keyOf(lineage[index]!)) as SessionRef | undefined
      if (!previous || (viewer && !this.canReadSession(previous, viewer))) break
      lineage.push(previous)
    }
    return lineage
  }

  chatRetrySettings(defaults: ChatRetryPolicy): ChatRetrySettings {
    return this.chatRetryStore.settings(defaults)
  }

  saveChatRetrySettings(defaults: ChatRetryPolicy, input: unknown): ChatRetrySettings {
    return this.chatRetryStore.save(defaults, input)
  }

  private atomic<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  hasSession(target: SessionRef) {
    return !!this.db.prepare('SELECT 1 FROM sessions WHERE key=?').get(keyOf(target))
  }
  /** Automatic history retains the original archive's permissions and cannot shadow a web thread. */
  legacyAutomaticVisible(target: SessionRef, viewer?: Viewer, transcriptUpdatedAt?: number) {
    const key = keyOf(target)
    const row = this.db.prepare('SELECT folder,archived,updated FROM sessions WHERE key=?').get(key)
    if (row) {
      if (transcriptUpdatedAt !== undefined && transcriptUpdatedAt <= Number(row.updated)) return false
      const folder = String(row.folder)
      if (row.archived !== 1 || this.folderSource(folder) !== 'archive' || !this.sharing.role(folder, viewer) ||
          !this.hasLegacyReceipts || !this.db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?').get(key)) return false
    }
    // Native IDs bound to a different web address keep that address's folder permissions.
    return !!this.db.prepare(`SELECT 1 WHERE ${this.unboundAutomaticThread('$native')}`).get({ native: target.id })
  }
  private unboundAutomaticThread(id: string) {
    return `NOT EXISTS (SELECT 1 FROM (
      SELECT session FROM native_threads WHERE native_id=${id}
      UNION ALL SELECT session FROM native_thread_predecessors WHERE native_id=${id}
      UNION ALL SELECT q.session FROM native_attempts a JOIN queue q ON q.id=a.id WHERE json_extract(a.data,'$.nativeId')=${id}
    ) WHERE session LIKE 'claude-code/%' AND session<>'claude-code/'||${id})`
  }
  private required(target: SessionRef) {
    const row = this.db.prepare(`SELECT s.*${this.locationColumn} FROM sessions s ${this.locationJoin} WHERE s.key=?`)
      .get(keyOf(target)) as unknown as SessionRow | undefined
    if (!row) throw new ServiceError(404, '会话不存在')
    return row
  }
  private entry(row: SessionRow, viewer?: Viewer): Session {
    const parent = row.parent ? this.db.prepare('SELECT ai,id FROM sessions WHERE key=?').get(row.parent) as SessionRef | undefined : null
    const queue = this.db.prepare(`SELECT COUNT(*) AS depth, COUNT(*) FILTER (WHERE state='pending') AS pending,
      COUNT(*) FILTER (WHERE state='running') AS running FROM queue WHERE session=?`).get(row.key)!
    const memos = this.cards.memoCount(row.key, viewer)
    const supplier = this.supplier(row.key)
    const unreadReplyId = this.reads.unreadReply(row.key, viewer?.id ?? '', !!queue.running)
    const failed = this.hasSessionRunFailures && !queue.running && !!this.db.prepare('SELECT 1 FROM session_run_failures WHERE session=?').get(row.key)
    const sidebarState: Session['sidebarState'] = unreadReplyId || failed ? {
      unseen: unreadReplyId ? true : undefined, failed: failed ? true : undefined,
    } : undefined
    return { ai: row.ai, id: row.id, name: row.name, folder: row.folder, ...(supplier ? { supplier } : {}),
      parent: parent ? { ai: parent.ai, id: parent.id } : null,
      ...(row.branch_message ? { branchMessage: row.branch_message } : {}),
      cwd: row.cwd || undefined,
      model: this.model('session', row.key),
      effort: this.effort('session', row.key),
      archived: !!row.archived, pinned: !!row.pinned,
      ...(row.pinned && row.pinned_rank !== null && row.pinned_rank !== undefined ? { pinnedRank: row.pinned_rank } : {}),
      updatedAt: row.updated, status: queue.running ? 'busy' : 'idle',
      ...(sidebarState ? { sidebarState } : {}), ...(unreadReplyId ? { unreadReplyId } : {}),
      ...(this.renewalPending(row.key) ? { renewing: true as const } : {}),
      queueCount: Number(queue.pending), queueDepth: Number(queue.depth), memoCount: memos }
  }
  markSessionRead(target: SessionRef, message: string, viewer?: Viewer): boolean {
    this.requireSessionRole(target, 'read', viewer)
    return this.reads.mark(keyOf(target), message, viewer?.id ?? '')
  }
  sessionSupplier(target: SessionRef, viewer?: Viewer, reopenArchived?: true): string | undefined {
    this.authorizeSubmission(target, viewer, reopenArchived)
    return this.supplier(keyOf(target))
  }
  private supplier(session: string) {
    return this.hasSessionSuppliers
      ? this.db.prepare('SELECT supplier FROM session_suppliers WHERE session=?').get(session)?.supplier as string | undefined : undefined
  }
  private saveSessionSupplier(session: string, supplier: string | null) {
    if (supplier === null) this.db.prepare('DELETE FROM session_suppliers WHERE session=?').run(session)
    else this.db.prepare(`INSERT INTO session_suppliers VALUES (?,?)
      ON CONFLICT(session) DO UPDATE SET supplier=excluded.supplier`).run(session, supplier)
  }
  private get locationJoin() { return this.hasLocations ? 'LEFT JOIN session_locations loc ON loc.session=s.key' : '' }
  private get locationColumn() { return this.hasLocations ? ', loc.cwd' : '' }

  private folderDirectory(id: string): string | undefined {
    return this.hasFolderLocations ? this.db.prepare('SELECT cwd FROM folder_locations WHERE folder=?').get(id)?.cwd as string | undefined : undefined
  }
  private saveFolderDirectory(id: string, cwd: string | null) {
    if (cwd === null) this.db.prepare('DELETE FROM folder_locations WHERE folder=?').run(id)
    else this.db.prepare('INSERT INTO folder_locations VALUES (?,?) ON CONFLICT(folder) DO UPDATE SET cwd=excluded.cwd').run(id, cwd)
  }
  pinWorkingDirectory(target: SessionRef, cwd: string): string {
    const key = keyOf(target)
    this.db.prepare('INSERT INTO session_locations VALUES (?,?) ON CONFLICT(session) DO NOTHING').run(key, cwd)
    return this.db.prepare('SELECT cwd FROM session_locations WHERE session=?').get(key)!.cwd as string
  }

  recordPeerWorkingDirectory(target: SessionRef, cwd: string) {
    if (!this.isPeerTaskWorkspace(target)) throw new Error('工作目录更新要求节点接待会话')
    this.db.prepare('INSERT INTO session_locations VALUES (?,?) ON CONFLICT(session) DO UPDATE SET cwd=excluded.cwd')
      .run(keyOf(target), cwd)
  }

  private archiveSource(query: ArchiveQuery, viewer?: Viewer, activeTerminalIds?: readonly string[],
    activeAutomaticIds?: readonly string[]) {
    const needle = query.q?.trim().toLowerCase()
    const ais = [...new Set(query.ais ?? [])]
    const filters: string[] = ['s.archived=1']
    const params: (string | number)[] = []
    // 身份预览取交集：真实登录者和被预览者都要能看见，归档才出现。
    for (const identity of [viewer, viewer?.actual]) {
      if (!identity || identity.superuser) continue
      filters.push(this.sharing.readableSessionFolderSql())
      params.push(identity.id)
    }
    if (ais.length) {
      filters.push(`s.ai IN (${ais.map(() => '?').join(',')})`)
      params.push(...ais)
    }
    if (needle) {
      const fields = ['s.name', 's.id', ...(this.hasLocations ? ['loc.cwd'] : [])]
      filters.push(`(${fields.map(field => `instr(search_fold(${field}),?)>0`).join(' OR ')})`)
      params.push(...fields.map(() => needle))
    }
    if (activeAutomaticIds?.length) {
      filters.push("(s.ai<>'claude-code' OR s.id NOT IN (SELECT value FROM json_each(?)))")
      params.push(JSON.stringify(activeAutomaticIds))
    }
    const observedArchive = activeAutomaticIds !== undefined && this.hasLegacyReceipts
    const updated = observedArchive ? `CASE WHEN automatic.target IS NOT NULL
        AND EXISTS (SELECT 1 FROM folder_sources f WHERE f.folder=s.folder AND f.source='archive')
        AND EXISTS (SELECT 1 FROM legacy_receipt_sessions r WHERE r.session=s.key)
        AND ${this.unboundAutomaticThread('automatic.target')}
      THEN MAX(s.updated,automatic.updated) ELSE s.updated END` : 's.updated'
    const saved = `SELECT s.key,s.ai,s.id,s.folder,s.name,s.parent,${updated} AS updated,s.archived,
      ${this.hasLocations ? 'loc.cwd' : 'NULL'} AS cwd,0 AS terminal FROM sessions s ${this.locationJoin}
      ${observedArchive ? "LEFT JOIN legacy_automatic_history automatic ON s.ai='claude-code' AND automatic.target=s.id" : ''}
      WHERE ${filters.join(' AND ')} ${this.visibleRenewalSessions}`
    let source = saved
    if (activeTerminalIds && (!viewer || viewer.superuser) && (!ais.length || ais.includes('claude-code'))) {
      source += ` UNION ALL SELECT 'claude-code/'||t.target,'claude-code',t.target,?,t.name,NULL,t.updated,1,t.cwd,1
        FROM terminal_tabs t WHERE t.target NOT IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key='claude-code/'||t.target)`
      params.push(terminalArchiveFolder.id, JSON.stringify(activeTerminalIds))
      if (needle) {
        source += ` AND (instr(search_fold(t.name),?)>0 OR instr(search_fold(t.target),?)>0 OR instr(search_fold(t.cwd),?)>0
          OR EXISTS (SELECT 1 FROM terminal_history h WHERE h.target=t.target AND instr(search_fold(h.thread),?)>0))`
        params.push(needle, needle, needle, needle)
      }
    }
    if (activeAutomaticIds && (!ais.length || ais.includes('claude-code'))) {
      source += ` UNION ALL SELECT 'claude-code/'||a.target,'claude-code',a.target,?,a.name,NULL,a.updated,1,a.cwd,2
        FROM legacy_automatic_history a WHERE a.target NOT IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.key='claude-code/'||a.target)
          AND ${this.unboundAutomaticThread('a.target')}`
      params.push(automaticArchiveFolder.id, JSON.stringify(activeAutomaticIds))
      if (needle) {
        source += ' AND (instr(search_fold(a.name),?)>0 OR instr(search_fold(a.target),?)>0 OR instr(search_fold(a.cwd),?)>0)'
        params.push(needle, needle, needle)
      }
    }
    return { source, params }
  }

  archiveCounts(viewer?: Viewer, activeTerminalIds?: readonly string[], activeAutomaticIds?: readonly string[]):
    NonNullable<Overview['archiveCounts']> {
    const { source, params } = this.archiveSource({}, viewer, activeTerminalIds, activeAutomaticIds)
    const counts = this.db.prepare(`SELECT ai,COUNT(*) AS total FROM (${source}) GROUP BY ai`).all(...params)
    return Object.fromEntries(counts.map(row => [row.ai, Number(row.total)]))
  }

  archivePage(offset: number, query: ArchiveQuery = {}, viewer?: Viewer, activeTerminalIds?: readonly string[],
    activeAutomaticIds?: readonly string[]): ArchivePage {
    const pageSize = 60
    const { source, params } = this.archiveSource(query, viewer, activeTerminalIds, activeAutomaticIds)
    const rows = this.db.prepare(`${source} ORDER BY updated DESC,key LIMIT ? OFFSET ?`)
      .all(...params, pageSize + 1, offset) as unknown as (SessionRow & { terminal: number })[]
    return { sessions: rows.slice(0, pageSize).map(row => row.terminal === 2
      ? archivedAutomaticSession(row.id, row.name, row.cwd ?? null, row.updated)
      : row.terminal === 1 ? archivedTerminalSession(row.id, row.name, row.cwd, row.updated) : this.entry(row, viewer)),
      nextOffset: rows.length > pageSize ? offset + pageSize : null }
  }

  overviewFolders(viewer?: Viewer): Folder[] {
    const storedFolders = this.db.prepare(this.hasLayout ? `SELECT f.*, COALESCE(l.sort,'created-asc') AS sort, l.removed
      FROM folders f LEFT JOIN folder_layout l ON l.folder=f.id ORDER BY l.rank IS NULL,l.rank,f.rowid`
      : 'SELECT * FROM folders ORDER BY rowid').all() as unknown as FolderRow[]
    const sidebar = this.folderSidebar.all()
    const { runtime: runtimeDefaults, supplier: supplierDefaults, permission: permissionDefaults } = this.folderDefaults.all()
    return storedFolders.flatMap(({ removed, ...folder }) => {
      const granted = this.sharing.role(folder.id, viewer)
      const source = this.folderSource(folder.id)
      const permission = granted && source ? 'read' : granted
      // 节点接待分组（peer-tasks-*）是系统自动建立的；没有未归档会话时只在归档视图出现。
      // 不按名称猜测：用户自己建的同名分组必须照常显示。
      const systemFolder = !source && !removed && folder.id.startsWith('peer-tasks-')
      const hasActiveSession = systemFolder
        ? !!this.db.prepare('SELECT 1 FROM sessions WHERE folder=? AND archived=0 LIMIT 1').get(folder.id)
        : false
      const hideAsArchived = systemFolder && !hasActiveSession
      return permission ? [{ ...folder, ...sidebar.get(folder.id), runtimeDefaults: runtimeDefaults.get(folder.id),
        supplierDefaults: supplierDefaults.get(folder.id), permissionDefaults: permissionDefaults.get(folder.id),
        permission, owner: viewer ? this.sharing.owner(folder.id) || undefined : undefined,
        ...(source ? { source } : {}),
        writable: !removed && !hideAsArchived && permission !== 'read' && !viewer?.actual,
        archived: !!removed || hideAsArchived,
        model: this.model('folder', folder.id),
        effort: this.effort('folder', folder.id), cwd: this.folderDirectory(folder.id) }] : []
    })
  }

  overview(includeArchived = true, viewer?: Viewer): Overview {
    const folders = this.overviewFolders(viewer)
    const where = `WHERE ${includeArchived ? '1=1' : 's.archived=0'} ${this.visibleRenewalSessions}`
    const sessions = this.db.prepare(this.hasLayout ? `SELECT s.*${this.locationColumn} FROM sessions s ${this.locationJoin}
      LEFT JOIN session_layout l ON l.session=s.key ${where} ORDER BY l.rank IS NULL,l.rank,s.rowid`
      : `SELECT s.*${this.locationColumn} FROM sessions s ${this.locationJoin} ${where} ORDER BY s.updated DESC,s.key`).all() as unknown as SessionRow[]
    const grouped = new Map<string, SessionRow[]>()
    for (const session of sessions) {
      const group = grouped.get(session.folder)
      if (group) group.push(session)
      else grouped.set(session.folder, [session])
    }
    const rows = folders.flatMap(({ id, sort }) => {
      const group = grouped.get(id) ?? []
      if (sort === 'created-desc') group.reverse()
      if (sort === 'updated-asc' || sort === 'updated-desc') group.sort((left, right) =>
        (left.updated - right.updated) * (sort === 'updated-asc' ? 1 : -1))
      return group
    })
    return { folders, sessions: rows.map(session => this.entry(session, viewer)), viewer }
  }
  conversation(target: SessionRef, viewer?: Viewer): Conversation<number> {
    const row = this.required(target)
    this.requireFolderRole(row.folder, 'read', viewer)
    const queueQuery = `SELECT q.*${this.hasModels ? ', qm.model' : ''}${this.hasEffort ? ', qm.effort' : ''}${this.recoverNative && this.owner ?
      ", a.due AS retry_at,json_extract(a.data,'$.modelBlocked') AS blocked" : ''}${this.hasQueuePolicies ?
      ", p.not_before,p.lease_until,q.state='pending' AND NOT EXISTS(SELECT 1 FROM messages WHERE id=q.id) AS editable" : ''}
      ${this.hasInterruptGuides ? ', g.item IS NOT NULL AS priority_guide,g.interrupted' : ''}
      ,EXISTS(SELECT 1 FROM peer_task_turns t WHERE t.id=q.id) AS peer_task
      ,EXISTS(SELECT 1 FROM session_trigger_messages m WHERE m.item=q.id) AS triggered
      ${this.hasQueueControls ? ', c.kind,c.resume_at,c.model AS control_model' : ''}
      ${this.hasControlEffort ? ', c.effort AS control_effort' : ''}
      ${this.hasControlModelReset ? ', c.reset_model AS control_model_reset' : ''}
      ${this.hasControlRuntime ? ', c.runtime AS control_runtime' : ''}
      ${this.nativeTakeover ? ', EXISTS(SELECT 1 FROM legacy_queue_resolutions r WHERE r.item=q.id) AS legacy_resolved' : ''}
      ${this.hasLegacyOutbox ? ', l.data AS legacy_outbox' : ''}${this.hasQueuePlanSources ? ', ps.sources AS plan_sources' : ''}
      ${this.hasWatches ? ', EXISTS(SELECT 1 FROM message_watches w WHERE w.session=q.session AND w.item=q.id) AS watched' : ''} FROM queue q
      ${this.hasModels ? 'LEFT JOIN queue_models qm ON qm.item=q.id' : ''}
      ${this.recoverNative && this.owner ? 'LEFT JOIN native_attempts a ON a.id=q.id' : ''}
      ${this.hasQueuePolicies ? 'LEFT JOIN queue_policy p ON p.item=q.id' : ''}
      ${this.hasInterruptGuides ? 'LEFT JOIN queue_interrupt_guides g ON g.item=q.id' : ''}
      ${this.hasQueueControls ? 'LEFT JOIN queue_controls c ON c.item=q.id' : ''}
      ${this.hasLegacyOutbox ? 'LEFT JOIN legacy_outbox_items l ON l.item=q.id' : ''}
      ${this.hasQueuePlanSources ? 'LEFT JOIN queue_plan_sources ps ON ps.item=q.id' : ''} WHERE q.session=?
      ORDER BY ${this.hasInterruptGuides ? '(g.item IS NOT NULL) DESC,' : ''}${this.hasQueueWeight ? 'q.weight DESC,' : ''}${this.hasQueuePolicies ? 'COALESCE(p.position,q.seq),' : ''} q.seq`
    const queue = this.db.prepare(queueQuery).all(row.key) as unknown as QueuedRow[]
    const queuePaused = this.hasQueuePolicies && !!this.db.prepare('SELECT 1 FROM queue_pauses WHERE session=?').get(row.key)
    const nextLegacyReview = this.nativeTakeover && queuePaused
      ? queue.find(item => item.state !== 'pending' || !item.legacy_resolved) : queue[0]
    const outboxState = this.hasLegacyOutbox
      ? this.db.prepare('SELECT data FROM legacy_outbox_state WHERE session=?').get(row.key)?.data
      : undefined
    const memos = this.cards.memos(row.key, viewer)
    const excerpts = this.cards.excerpts(row.key, viewer)
    const agentDetails = this.hasAgentDetails ? 'a.label,a.model' : 'NULL AS label,NULL AS model'
    const agents = this.db.prepare(`SELECT a.id,a.status,a.task,a.summary,${agentDetails},q.state='running' AS running
      FROM session_agents a LEFT JOIN queue q ON q.id=a.turn WHERE a.session=? ORDER BY a.updated DESC,a.id`).all(row.key) as unknown as AgentRow[]
    const legacyAgents = this.hasLegacyAgents && this.db.prepare('SELECT data FROM legacy_session_agents WHERE session=?').get(row.key)?.data
    const recorded = agents.map(({ id, label, task, model, summary, status, running }): AgentActivity => ({ id, label: label ?? undefined,
      task: task ?? undefined, model: model ?? undefined, summary: summary ?? undefined,
      status: !running && agentActive(status) ? 'unknown' : status }))
      .sort((left, right) => Number(agentActive(right.status)) - Number(agentActive(left.status)))
    const legacyPermissionMode = this.legacyPermissionMode(target)
    const queueNow = Date.now()
    return { session: { ...this.entry(row, viewer), ...(legacyPermissionMode ? { legacyPermissionMode } : {}) },
      turn: null, ...this.messagePage(row.key),
      queuePaused,
      queueAutoPlan: this.hasAutoQueuePlan && !!this.db.prepare('SELECT 1 FROM queue_autoplan WHERE session=?').get(row.key),
      legacyOutbox: typeof outboxState === 'string' ? JSON.parse(outboxState) as LegacyOutboxState : undefined,
      hasLegacyCheckpoint: this.hasLegacyCheckpoints &&
        !!this.db.prepare('SELECT 1 FROM legacy_turn_checkpoints WHERE session=?').get(row.key) || undefined,
      agents: typeof legacyAgents === 'string' ? mergeAgentEvidence(recorded, JSON.parse(legacyAgents) as AgentActivity[]) : recorded,
      queue: queue.map(item => ({ id: item.id, text: item.text, createdAt: item.created, state: item.state,
        ...(item.weight ? { weight: item.weight } : {}),
        ...(item.watched ? { watched: true } : {}),
        ...(item.goal ? { goalContinuation: true } : {}),
        ...(item.supplier ? { supplier: item.supplier } : {}),
        ...(item.sandbox ? { sandbox: item.sandbox } : {}),
        ...(item.runner_default_permission ? { runnerDefaultPermission: true } : {}),
        ...(item.codex_plan ? { codexPlan: true } : {}),
        control: controlOf(item),
        ...(item.plan_sources ? { planSources: JSON.parse(item.plan_sources) as QueuePlanSource[] } : {}),
        legacy: item.legacy_outbox ? JSON.parse(item.legacy_outbox) as QueueItem['legacy'] : undefined,
        retryAt: item.state === 'pending' && item.retry_at ? item.retry_at : undefined,
        model: item.model ?? undefined,
        modelBlocked: item.state === 'pending' ? item.blocked ?? undefined
          : item.state === 'failed' && item.error === codexLoginExpired ? 'login' : undefined,
        effort: item.effort ?? undefined,
        editable: !!item.editable && !item.priority_guide && !item.goal, notBefore: item.not_before ?? undefined,
        priorityGuide: !!item.priority_guide || undefined,
        planEligible: !!item.editable && !item.goal && !item.priority_guide && !item.kind && !item.approval_actor &&
          !item.peer_task && !item.triggered && item.not_before == null && !(Number(item.lease_until) > queueNow) || undefined,
        editingUntil: item.lease_until && item.lease_until > queueNow ? item.lease_until : undefined,
        deliveryEvidence: item.state === 'uncertain' && !item.interrupted
          ? item.legacy_outbox
            ? item === nextLegacyReview ? this.legacyDeliveryEvidence(target, item, item === queue[0]) : undefined
            : this.deliveryEvidence(item.id, this.hasAttempts ? this.nativeAttempt(item.id) : undefined, item.id === queue[0]?.id, !!item.goal)
          : undefined,
        error: item.error || undefined, attachments: JSON.parse(item.attachments) as Attachment[] })),
      memos: memos.map(item => ({ id: item.id, text: item.text, updatedAt: item.updated })),
      excerpts: excerpts.map(item => ({ messageId: item.id, text: item.text, updatedAt: item.updated,
        ...(item.role ? { source: { role: item.role, createdAt: item.created ?? undefined } } : { sourceMissing: true }) })),
    }
  }
  history(target: SessionRef, before: number): HistoryPage {
    return this.messagePage(this.required(target).key, before)
  }

  /**
   * Session keys with user or assistant messages in one local day. The host
   * diary uses this read-only census instead of scanning every stored session.
   */
  diaryActiveSessions(start: number, end: number): string[] {
    return (this.db.prepare(`SELECT DISTINCT session FROM messages
      WHERE created>=? AND created<? AND role IN ('user','assistant')`)
      .all(start, end) as { session: string }[]).map(row => String(row.session))
  }

  /**
   * Messages needed to close each turn for the requested sessions: the last
   * prompt before the day (so a cross-midnight turn keeps its request) and every
   * message until the day ends. Records stay in seq order for stable pairing.
   */
  diaryMessages(sessions: readonly string[], start: number, end: number): DiaryMessageRow[] {
    const rows: DiaryMessageRow[] = []
    for (const session of sessions) {
      const opening = this.db.prepare(`SELECT MAX(seq) AS seq FROM messages
        WHERE session=? AND role='user' AND created<?`).get(session, start) as { seq: number | null } | undefined
      rows.push(...this.db.prepare(`SELECT session,id,role,text,created,seq FROM messages
        WHERE session=? AND created<? AND seq>=? AND role IN ('user','assistant') ORDER BY seq`)
        .all(session, end, Number(opening?.seq ?? 0)) as unknown as DiaryMessageRow[])
    }
    return rows
  }

  /**
   * Calendar workload source: prompts with the reply that closed them. A prompt
   * whose queue item is still running stays open, so today's total keeps moving.
   */
  diaryWorkloadRows(sessions: readonly string[]): DiaryWorkloadRow[] {
    const rows: DiaryWorkloadRow[] = []
    for (const session of sessions) {
      rows.push(...this.db.prepare(`SELECT session,id,role,created,seq,
        EXISTS(SELECT 1 FROM queue q WHERE q.id=messages.id AND q.state='running') AS running
        FROM messages WHERE session=? AND role IN ('user','assistant') ORDER BY seq`)
        .all(session) as unknown as DiaryWorkloadRow[])
    }
    return rows
  }

  /** Folder owner ids; the host diary attributes one folder to exactly one owner. */
  diaryFolderOwners(): Record<string, string> {
    return Object.fromEntries((this.db.prepare('SELECT folder,owner FROM folder_sharing').all() as
      { folder: string; owner: string }[]).map(row => [String(row.folder), String(row.owner)]))
  }

  /** Owners with activity that day, using the same folder attribution as the export. */
  diaryOwners(start: number, end: number): string[] {
    return (this.db.prepare(`SELECT DISTINCT f.owner AS owner FROM messages m
      JOIN sessions s ON s.key=m.session JOIN folder_sharing f ON f.folder=s.folder
      WHERE m.created>=? AND m.created<? AND m.role IN ('user','assistant') AND f.owner<>''`)
      .all(start, end) as { owner: string }[]).map(row => String(row.owner))
  }

  legacyCheckpoint(target: SessionRef, viewer?: Viewer): LegacyContinuation {
    this.requireSessionRole(target, 'read', viewer)
    const { checkpoint, plan, attachments } = this.storedLegacyCheckpoint(target)
    if (plan.action !== 'hold') {
      const original = checkpoint.outboxId ? this.legacyMessageId(target, checkpoint.outboxId) : undefined
      const context = plan.action === 'new-thread' ? this.handoffContext(target, original ?? '', '') : undefined
      plan.previewPrompt = legacyAttemptInput(plan.action, checkpoint, context).prompt
    }
    return { checkpoint, plan, attachments }
  }
  canGuideInterruptedTurn(target: SessionRef): boolean {
    if (!this.nativeTakeover || !this.hasLegacyCheckpoints || !this.runtimeAvailable(target)) return false
    const data = this.db.prepare('SELECT data FROM legacy_turn_checkpoints WHERE session=?').get(keyOf(target))?.data
    if (typeof data !== 'string') return false
    const { checkpoint } = JSON.parse(data) as StoredLegacyCheckpoint
    const thread = this.nativeThread(target)
    const blocked = this.db.prepare(`SELECT 1 FROM queue WHERE session=? AND state IN ('running','uncertain') LIMIT 1`).get(keyOf(target))
    return checkpoint.status === 'interrupted' && !checkpoint.awaitingEvidence && !checkpoint.pendingHandoff &&
      !checkpoint.retryOriginal && !!(checkpoint.delivered || checkpoint.recoveryDelivered) &&
      !!thread && thread.nativeId === checkpoint.nativeId && !blocked
  }
  guideInterruptedTurn(target: SessionRef, id: string, viewer?: Viewer) {
    this.atomic(() => {
      const session = this.queueSession(target, viewer)
      if (!this.canGuideInterruptedTurn(target)) throw new ServiceError(409, '旧版轮次仍需核对，暂不能引导')
      const existing = this.db.prepare('SELECT item FROM queue_interrupt_guides WHERE item=? AND session=?').get(id, session)
      if (existing) return
      const row = this.editableQueued(session, id)
      const imported = this.hasLegacyOutbox && this.db.prepare('SELECT 1 FROM legacy_outbox_items WHERE item=?').get(id)
      if (imported || row.kind || Number(row.lease_until) > Date.now() || Number(row.not_before) > Date.now() ||
          row.supplier !== (this.nativeThread(target)?.supplier ?? null)) {
        throw new ServiceError(409, '此消息当前不能用作原线程引导')
      }
      // Use the existing priority delivery. The operator pause, goal and historical receipt are independent.
      this.db.prepare('INSERT INTO queue_interrupt_guides (session,item,interrupted) VALUES (?,?,NULL)').run(session, id)
    })
  }
  private storedLegacyCheckpoint(target: SessionRef): StoredLegacyCheckpoint {
    const data = this.hasLegacyCheckpoints && this.db.prepare('SELECT data FROM legacy_turn_checkpoints WHERE session=?').get(keyOf(target))?.data
    if (typeof data !== 'string') throw new ServiceError(404, '没有已采集的旧版续流检查点')
    return JSON.parse(data) as StoredLegacyCheckpoint
  }
  private messagePage(key: string, before?: number): HistoryPage {
    const limit = 50
    const query = `SELECT messages.*, message_activity.activity, queue.state='running' AS running, ${this.collection.column()} AS favorite
      ${this.hasWatches ? ', EXISTS(SELECT 1 FROM message_watches w WHERE w.session=messages.session AND w.item=messages.id) AS watched' : ''}
      ${this.hasQueuePlanSources ? ', ps.sources AS plan_sources' : ''} FROM messages
      LEFT JOIN message_activity ON message_activity.id=messages.id LEFT JOIN queue ON queue.id=messages.id
      ${this.hasQueuePlanSources ? 'LEFT JOIN queue_plan_sources ps ON ps.item=messages.id' : ''}
      ${this.collection.join()}
      WHERE messages.session=?`
    const rows = (before === undefined
      ? this.db.prepare(`${query} ORDER BY messages.seq DESC LIMIT ?`).all(key, limit + 2)
      : this.db.prepare(`${query} AND messages.seq<? ORDER BY messages.seq DESC LIMIT ?`).all(key, before, limit + 2)) as unknown as MessageRow[]
    // Preserve the prompt when the page would start with just its reply.
    const count = limit + Number(rows[limit - 1]?.role === 'assistant' && rows[limit]?.role === 'user')
    const page = rows.slice(0, count).reverse()
    return { nextBefore: rows.length > count ? page[0]!.seq : null,
      messages: page.map(item => ({ id: item.id, role: item.role, text: item.text, createdAt: item.created,
        model: item.model || undefined, favorite: !!item.favorite || undefined, ...(item.watched ? { watched: true } : {}),
        ...(item.plan_sources ? { planSources: JSON.parse(item.plan_sources) as QueuePlanSource[] } : {}),
        ...(item.trace ? { trace: JSON.parse(item.trace) as ChatMessage['trace'] } : {}),
        usage: item.usage ? JSON.parse(item.usage) as MessageUsage : undefined,
        activity: item.activity ? (JSON.parse(item.activity) as ToolActivity[]).map(row =>
          row.status === 'running' && !item.running ? { ...row, status: 'unknown' } : row) : undefined,
        attachments: JSON.parse(item.attachments) as Attachment[] })) }
  }
  submit(id: string, selection: Selection, text: string, files: IncomingFile[], viewer?: Viewer, model?: SubmitOptions,
    peerTask?: PeerTaskAdmission): Session {
    return this.submitMessage(id, selection, text, files, viewer, model, peerTask)
  }

  /** Called by TerminalQueuePlans while it holds the transaction sealing the source terminal items. */
  createTerminalPlanBranch(task: string, sources: readonly TerminalPlanSource[], options: {
    cwd?: string; model?: string | null; effort?: string | null; supplier?: string; catalog: RuntimeModels
  }) {
    if (!this.db.isTransaction) throw new Error('拆分终端队列需要同一写事务')
    const ai = 'claude-code'
    const folder = terminalPlanFolder
    if (!this.folderSource(folder)) {
      if (this.db.prepare('SELECT 1 FROM folders WHERE id=?').get(folder)) throw new ServiceError(409, '并行终端分组标识已被占用')
      this.ensureFolder(folder, '终端并行会话', ai, '#8a71a8')
      this.folderSources.save(folder, 'automatic')
      this.sharing.install(folder, '', { manage: [], edit: [], read: [] })
    }
    const session = { ai, id: randomUUID() } as const
    const item = randomUUID()
    const key = keyOf(session)
    const { catalog, supplier, cwd } = options
    const requested = options.model && catalog.models.includes(options.model) ? options.model : null
    const availableEfforts = effortLevels(catalog, requested ?? catalog.defaultModel)
    const effort = options.effort && availableEfforts.includes(options.effort) ? options.effort : undefined
    const selection = { draft: { ...session, folder, parent: null } }
    const files = sources.flatMap(source => source.images.map(image => ({ ...image, type: image.mime })))
    this.submitMessage(item, selection, task, files, undefined, { requested, allowed: catalog.models,
      defaultModel: catalog.defaultModel, catalog, draftEffort: effort, supplier, defaultCwd: cwd }, undefined, true)
    const comments = this.db.prepare('SELECT 1 FROM session_comments WHERE id=?')
    for (const source of sources) for (const comment of source.comments) {
      this.comments.importQueued(key, item, comments.get(comment.id) ? { ...comment, id: randomUUID() } : comment)
    }
    const originals: QueuePlanSource[] = sources.map(source => ({ id: source.id, text: source.text,
      ...(source.images.length ? { files: source.images.map(file => file.name) } : {}) }))
    this.db.prepare('INSERT INTO queue_plan_sources VALUES (?,?)').run(item, JSON.stringify(originals))
    return { session, item }
  }

  private submitMessage(id: string, selection: Selection, text: string, files: IncomingFile[], viewer?: Viewer, model?: SubmitOptions,
    peerTask?: PeerTaskAdmission, terminalBranch = false): Session {
    const requestedApprovalActor = model?.hostToolApproval ? viewer?.id : undefined
    if (model?.hostToolApproval && (!viewer?.superuser || !requestedApprovalActor)) throw new ServiceError(403, '工具审批需要管理员账号')
    const signature: unknown[] = [selection, text, files.map(file => [file.name, file.type, file.bytes.byteLength])]
    if (model?.requested !== undefined) signature.push(model.requested)
    if (model?.notBefore !== undefined) signature.push({ notBefore: model.notBefore })
    if (model?.reopenArchived) signature.push({ reopenArchived: true })
    if (model?.requestedCwd !== undefined) signature.push({ cwd: model.requestedCwd })
    if (model?.effort !== undefined) signature.push({ effort: model.effort })
    if (model?.draftEffort !== undefined) signature.push({ draftEffort: model.draftEffort })
    if (model?.supplier !== undefined) signature.push({ supplier: model.supplier })
    if (model?.sandbox !== undefined) signature.push({ sandbox: model.sandbox })
    if (model?.runnerDefaultPermission) signature.push({ runnerDefaultPermission: true })
    if (model?.codexPlan) signature.push({ codexPlan: true })
    if (model?.legacyDraftPermission !== undefined) signature.push({ legacyDraftPermission: model.legacyDraftPermission })
    if (model?.draftPermission !== undefined) signature.push({ draftPermission: model.draftPermission })
    if (model?.legacyBrowserGuide) signature.push({ legacyBrowserGuide: true })
    if (requestedApprovalActor) signature.push({ approvalActor: requestedApprovalActor, ...(model?.hostToolApproval === 'shared' ? { shared: true } : {}) })
    if (peerTask) signature.push({ peerTask: peerTask.fingerprint })
    const hash = createHash('sha256').update(JSON.stringify(signature))
    for (const file of files) hash.update(file.bytes)
    const fingerprint = hash.digest('hex')
    const write = () => {
      this.preventLegacyReplay(id, viewer)
      const title = model?.draftTitle
      if (title && !selection.draft) throw new ServiceError(422, '只有草稿可以提交初始会话名称')
      const receipt = this.db.prepare('SELECT * FROM receipts WHERE id=?').get(id)
      if (receipt) {
        const row = this.db.prepare('SELECT * FROM sessions WHERE key=?').get(receipt.session!) as unknown as SessionRow
        this.requireFolderRole(row.folder, 'edit', viewer)
        if (receipt.fingerprint !== fingerprint) throw new ServiceError(409, '消息编号已用于另一条提交')
        // Title revisions are metadata for the opening receipt. The model input itself stays idempotent.
        if (title && !row.archived) this.applyDraftTitle(row, id, title)
        return this.entry(this.required(row), viewer)
      }
      if (model?.reopenArchived && !selection.session) throw new ServiceError(400, '续问归档需要已有会话')
      let target = selection.session
      let openedDraftTitle: string | undefined
      let requestedCwd: string | undefined
      let branchContext: { prompt: string; file: IncomingFile } | undefined
      if (model?.draftEffort !== undefined && !selection.draft) throw new ServiceError(409, '只有草稿可初始化会话思考强度')
      for (const effort of [model?.effort, model?.draftEffort]) {
        if (effort != null && !model?.catalog && !model?.allowedEfforts?.includes(effort)) throw new ServiceError(422, '所选思考强度不在当前运行器目录中')
      }
      if (model?.requestedCwd !== undefined) {
        if (!selection.draft && selection.session?.ai !== 'codex') throw new ServiceError(409, '已有会话的工作目录固定')
        requestedCwd = model.resolveCwd?.(model.requestedCwd)
        if (!requestedCwd) throw new ServiceError(422, '请选择可用的工作目录')
      }
      if (!target && selection.draft) {
        const draft = selection.draft
        if (!terminalBranch) this.requireFolderRole(draft.folder, 'edit', viewer)
        const group = this.activeFolder(draft.folder)
        if (!group || !harnesses.includes(draft.ai)) throw new ServiceError(409, '分组配置已变化')
        if (draft.parent) {
          const parent = this.required(draft.parent)
          if (parent.archived || parent.folder !== draft.folder) throw new ServiceError(409, '父会话已移组或归档')
          if (draft.branchMessage && draft.branchMessage.length > 100) throw new ServiceError(422, '分支起点无效')
        } else if (draft.branchMessage) {
          throw new ServiceError(422, '分支消息缺少父会话')
        }
        const question = text.split(/(?:^|\n\n)【本条偏好】\n/, 1)[0]
        const name = title?.name ?? [...(question.split('\n').find(line => line.trim())?.trim() || files[0]?.name || '新会话')].slice(0, 26).join('')
        target = { ai: draft.ai, id: draft.id }
        const stored = this.db.prepare('INSERT OR IGNORE INTO sessions (key, ai, id, folder, name, parent, branch_message, updated, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)').run(
          keyOf(target), draft.ai, draft.id, draft.folder, name, draft.parent ? keyOf(draft.parent) : null,
          draft.branchMessage ?? null, Date.now())
        if (stored.changes && draft.branchMessage && draft.parent) branchContext = this.branchHandoff(draft.parent, draft.branchMessage)
        if (stored.changes) openedDraftTitle = name
        const overrideSupplier = model?.supplier !== undefined
        if (model?.resolveDraftSupplier && model.supplier === undefined) {
          if (!stored.changes && this.required(target).folder !== draft.folder) throw new ServiceError(409, '草稿位置已变化')
          const setting = stored.changes ? this.folderSupplierSetting(draft.folder, draft.ai)
            : { supplier: this.supplier(keyOf(target)) ?? null }
          if (setting) {
            const { supplier, catalog } = model.resolveDraftSupplier(setting)
            model = { ...model, supplier, catalog, allowed: catalog.models, defaultModel: catalog.defaultModel }
          }
        }
        if (!stored.changes && model?.draftPermission !== undefined && (this.legacyPermissionMode(target) ?? null) !== model.draftPermission) {
          throw new ServiceError(409, '草稿的运行权限已初始化')
        }
        if (model?.legacyDraftPermission !== undefined) {
          if (!stored.changes) throw new ServiceError(409, '草稿的运行权限已初始化')
          this.saveLegacyPermission(target, model.legacyDraftPermission)
        }
        if (stored.changes && model?.resolveDraftPermission && model.sandbox === undefined && model.legacyDraftPermission === undefined) {
          const inherited = model.draftPermission === undefined ? this.folderDefaults.permission(draft.folder, draft.ai) : model.draftPermission
          // 分组默认档位未在接管运行器中开放时不再拦截发送，改按运行器默认权限执行。
          if (inherited && model.resolveDraftPermission(inherited)) this.saveLegacyPermission(target, inherited)
        }
        if (stored.changes && model?.supplier) this.saveSessionSupplier(keyOf(target), model.supplier)
        const { model: groupModel, effort: groupEffort } = this.folderDefaults.runtime(draft.folder, draft.ai, group.harness)
        const draftModel = model?.requested === undefined
          ? overrideSupplier && model?.supplier && groupModel && !model.allowed.includes(groupModel) ? undefined : groupModel : model.requested
        if (stored.changes && draftModel) this.saveModel('session', keyOf(target), draftModel)
        const draftEffort = model?.draftEffort === undefined ? groupEffort : model.draftEffort
        if (stored.changes && draftEffort) {
          const supported = !model?.catalog || effortLevels(model.catalog, draftModel).includes(draftEffort)
          if (!supported && model?.draftEffort !== undefined) throw new ServiceError(422, '所选模型不支持新会话的思考强度')
          if (supported) this.saveEffort('session', keyOf(target), draftEffort)
        }
        const cwd = requestedCwd ?? this.folderDirectory(draft.folder) ?? model?.defaultCwd
        if (stored.changes && cwd) this.pinWorkingDirectory(target, cwd)
      }
      if (!target) throw new ServiceError(400, '请选择会话')
      const session = this.required(target)
      const folder = terminalBranch ? session.folder : this.authorizeSubmission(target, viewer, model?.reopenArchived)
      if (model?.legacyBrowserGuide) {
        if (!this.nativeTakeover || !selection.session) throw new ServiceError(422, '旧版引导需要已接管的会话')
        const hasCheckpoint = this.hasLegacyCheckpoints &&
          this.db.prepare('SELECT 1 FROM legacy_turn_checkpoints WHERE session=?').get(session.key)
        const unfinished = this.hasLegacyOutbox && this.db.prepare(`SELECT 1 FROM legacy_outbox_state
          WHERE session=? AND (json_extract(data,'$.failedTurn')=1 OR
            COALESCE(json_extract(data,'$.turnStatus'),'completed')<>'completed')`).get(session.key)
        if (hasCheckpoint || unfinished) {
          throw new ServiceError(409, '旧版引导仍有未决轮次，请先核对投递')
        }
      }
      const scope = viewer && this.hostApprovalScope(folder, viewer)
      const ownerDefault = model?.ownerNativeDefault
      const sessionMode = this.legacyPermissionMode(target)
      // Native tools stay bound to the sender through the same captured approval scope as approval turns.
      const nativePermission = this.nativeTakeover && ownerDefault && scope && !peerTask && !model?.legacyBrowserGuide &&
        !requestedApprovalActor && !model?.runnerDefaultPermission && !model?.sandbox && !model?.codexPlan &&
        (this.legacyPermissionMode(target) ?? ownerDefault) === ownerDefault ? ownerDefault : undefined
      // 会话级「逐项审批」自动绑定发送者，后续轮次沿用，不再由每条消息单独开启。
      const modeApproval = !requestedApprovalActor && !!viewer?.superuser && session.ai === 'claude-code' && sessionMode === 'default' &&
        !model?.sandbox && !model?.codexPlan && !model?.runnerDefaultPermission && !peerTask && !model?.legacyBrowserGuide
      const approvalScope = model?.hostToolApproval === 'shared' || (nativePermission && scope === 'shared') ||
        (modeApproval && scope === 'shared') ? 'shared' : 'private'
      if (requestedApprovalActor && scope !== approvalScope) {
        throw new ServiceError(403, '当前分组不允许所选工具审批方式')
      }
      if (model?.sandbox !== undefined && (session.ai !== 'codex' || !codexSandboxes.includes(model.sandbox))) {
        throw new ServiceError(422, '不支持此运行权限')
      }
      if (model?.runnerDefaultPermission && (!this.nativeTakeover || !selection.session || session.ai === 'codex' ||
        model.sandbox !== undefined || (model.hostToolApproval && session.ai !== 'claude-code') || model.codexPlan || model.legacyBrowserGuide || peerTask)) {
        throw new ServiceError(422, '续接运行权限设置无效')
      }
      if (model?.codexPlan && session.ai !== 'codex') throw new ServiceError(422, '不支持 Codex 计划模式')
      if (selection.draft && session.folder !== selection.draft.folder) throw new ServiceError(409, '草稿位置已变化')
      if (requestedCwd !== undefined && session.cwd !== requestedCwd) {
        if (selection.draft) throw new ServiceError(409, '草稿已用另一工作目录启动')
        if (this.db.prepare('SELECT 1 FROM queue WHERE session=?').get(session.key)) {
          throw new ServiceError(409, '请等当前会话的发件箱清空后再更换工作目录')
        }
        this.db.prepare('INSERT INTO session_locations VALUES (?,?) ON CONFLICT(session) DO UPDATE SET cwd=excluded.cwd')
          .run(session.key, requestedCwd)
      }
      const currentSupplier = this.supplier(session.key)
      const supplier = model?.supplier === undefined ? currentSupplier : model.supplier ?? undefined
      const sameSupplier = supplier === currentSupplier
      const choice = model?.requested === undefined ? sameSupplier ? this.model('session', session.key) : undefined : model.requested
      const pinned = choice ?? model?.defaultModel ?? null
      if (supplier === combinationSupplier && !pinned) throw new ServiceError(422, '组合供应没有默认模型，请明确选择模型')
      if (pinned && model && !model.allowed.includes(pinned)) throw new ServiceError(422, '所选模型不在当前运行器目录中')
      const effort = model?.effort === undefined ? sameSupplier ? this.effort('session', session.key) : undefined : model.effort
      const supported = model?.catalog ? effortLevels(model.catalog, pinned) : model?.allowedEfforts
      if (effort && model && !supported?.includes(effort)) throw new ServiceError(422, '所选模型不支持此思考强度')
      if (session.archived && folder !== session.folder) {
        this.db.prepare('UPDATE sessions SET folder=?,archived=0 WHERE key=?').run(folder, session.key)
        this.db.prepare('DELETE FROM session_layout WHERE session=?').run(session.key)
        // Imported history can carry a hold left by the old archive barrier.
        if (this.hasLegacyOutbox) this.db.prepare(`DELETE FROM queue_pauses WHERE session=?
          AND NOT EXISTS(SELECT 1 FROM queue WHERE session=?)
          AND EXISTS(SELECT 1 FROM legacy_outbox_state WHERE session=?
            AND json_extract(data,'$.operatorPaused')=0 AND json_extract(data,'$.failedTurn')=0
            AND COALESCE(json_extract(data,'$.turnStatus'),'completed')='completed')`).run(session.key, session.key, session.key)
      }
      if (branchContext) {
        text = branchContext.prompt + text
        files = [...files, branchContext.file]
      }
      const attachments = files.map(file => this.addAttachment(session.key, file))
      this.db.prepare(`INSERT INTO queue (id,session,text,attachments,state,created,supplier,sandbox,approval_actor,approval_shared,codex_plan,runner_default_permission,native_permission)
        VALUES (?,?,?,?,'pending',?,?,?,?,?,?,?,?)`)
        .run(id, session.key, text, JSON.stringify(attachments), Date.now(), supplier ?? null, model?.sandbox ?? null,
          requestedApprovalActor ?? (nativePermission ? viewer!.id : modeApproval ? viewer!.id : null),
          Number(approvalScope === 'shared'), Number(model?.codexPlan === true),
          Number(!!model?.runnerDefaultPermission), nativePermission ?? null)
      if (model?.legacyBrowserGuide) {
        this.db.prepare('INSERT INTO queue_interrupt_guides (session,item,interrupted) VALUES (?,?,NULL)').run(session.key, id)
      }
      if (model || pinned || effort) this.db.prepare('INSERT INTO queue_models (item,model,effort,effort_override) VALUES (?,?,?,?)')
        .run(id, pinned, effort ?? null, Number(model?.effort !== undefined))
      if (model?.notBefore !== undefined) this.db.prepare('INSERT INTO queue_policy (item,not_before) VALUES (?,?)').run(id, model.notBefore)
      this.db.prepare('INSERT INTO receipts VALUES (?, ?, ?)').run(id, session.key, fingerprint)
      if (openedDraftTitle !== undefined && !terminalBranch && !peerTask) {
        this.draftTitleReceipts.create(id, session.key, openedDraftTitle, title?.revision ?? 0)
      }
      if (model?.notBefore !== undefined) this.db.prepare('INSERT INTO submission_schedules VALUES (?,?)').run(id, model.notBefore)
      if (peerTask) {
        if (keyOf(peerTask.session) !== session.key) throw new ServiceError(409, '节点任务与工作区会话不匹配')
        recordPeerTask(this.db, id, session.key, peerTask, Date.now())
      }
      this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(Date.now(), session.key)
      return this.entry(this.required(target), viewer)
    }
    return terminalBranch ? write() : this.atomic(write)
  }
  private applyDraftTitle(session: SessionRow, opening: string, title: DraftTitle) {
    const saved = this.draftTitleReceipts.find(opening, session.key)
    if (saved && session.name === saved.name && title.revision > Number(saved.revision)) {
      this.db.prepare('UPDATE sessions SET name=? WHERE key=?').run(title.name, session.key)
      this.draftTitleReceipts.update(opening, title.name, title.revision)
    }
  }
  peerTask(turnId: string) {
    return peerTaskTurn(this.db, turnId)
  }

  peerTaskExecution(turnId: string) {
    return peerTaskExecution(this.db, turnId)
  }
  isPeerTaskWorkspace(target: SessionRef) {
    const key = keyOf(target)
    return !!this.db.prepare(`SELECT 1 FROM peer_task_sessions WHERE workspace_session=?
      UNION ALL SELECT 1 FROM receipts r JOIN peer_task_turns t ON t.id=r.id WHERE r.session=? LIMIT 1`).get(key, key)
  }
  peerTaskTakeoverNode() {
    return this.db.prepare('SELECT node FROM peer_task_takeover').get()?.node
  }
  legacyPeerTaskReceipt(requestId: string) {
    const row = this.db.prepare('SELECT turn FROM peer_task_legacy_receipts WHERE request_id=?').get(requestId)
    return row && this.peerTask(String(row.turn))
  }
  importedPeerHistory(id: string) {
    return !!this.db.prepare('SELECT 1 FROM peer_task_hosted_history WHERE session=?').get(id)
  }
  importedPeerTaskSnapshots(session: string) {
    return this.db.prepare(`SELECT l.snapshot FROM peer_task_turns t
      JOIN peer_task_legacy_receipts l ON l.turn=t.id WHERE t.session=? ORDER BY t.rowid`)
      .all(session).map(row => JSON.parse(String(row.snapshot)) as Record<string, unknown>)
  }
  importedPeerTaskSnapshot(id: string) {
    const row = this.db.prepare(`SELECT l.snapshot FROM peer_task_legacy_receipts l
      JOIN peer_task_turns t ON t.id=l.turn JOIN peer_task_hosted_history h ON h.session=t.session WHERE l.turn=?`).get(id)
    return row && JSON.parse(String(row.snapshot)) as Record<string, unknown>
  }
  importedPeerThreadBinding(target: SessionRef) {
    const row = this.db.prepare('SELECT binding FROM peer_task_hosted_threads WHERE workspace_session=?').get(keyOf(target))
    return row && JSON.parse(String(row.binding)) as LegacyPeerThreadBinding
  }
  recoveredWebPeerThread(target: SessionRef): LegacyPeerThreadBinding | undefined {
    if (!this.nativeTakeover || target.ai !== 'claude-code') return
    const row = this.db.prepare(`SELECT binding FROM peer_task_hosted_threads
      WHERE json_extract(binding,'$.owner')=1 AND json_extract(binding,'$.needsSupplier')=1
        AND json_extract(binding,'$.transcript.target.ai')=? AND json_extract(binding,'$.transcript.target.id')=?`).get(target.ai, target.id)
    return row && JSON.parse(String(row.binding)) as LegacyPeerThreadBinding
  }
  adoptRecoveredWebPeerThread(target: SessionRef, id: string, supplier: string | undefined, binding: LegacyPeerThreadBinding) {
    return this.atomic(() => {
      const key = keyOf(target)
      const attempt = this.nativeAttempt(id)
      const current = this.required(target)
      if (!attempt || attempt.phase !== 'migration' || attempt.nativeId || attempt.hostedCheckpoint || this.nativeThread(target) || !current.cwd ||
          relative(current.cwd, binding.cwd) || !isDeepStrictEqual(this.recoveredWebPeerThread(target), binding) ||
          !this.db.prepare("SELECT 1 FROM queue WHERE id=? AND session=? AND state='running'").get(id, key) ||
          !this.db.prepare(`SELECT 1 WHERE ${this.unboundAutomaticThread('$native')}`).get({ native: target.id })) {
        throw new ServiceError(409, '原网页会话的线程归属已变化')
      }
      this.saveNativeThread(key, target.id, supplier ?? null)
      const resumed: NativeAttempt = { ...attempt, phase: 'original', nativeId: target.id, context: undefined }
      this.saveNativeAttempt(id, resumed)
      return resumed
    })
  }
  peerTaskWebSessions(id: string, viewer: Viewer): SessionRef[] {
    if (!this.hasLegacyReceipts) return []
    const migrated = this.db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?')
    return harnesses.flatMap(ai => {
      const binding = this.importedPeerThreadBinding({ ai, id })
      if (!binding?.owner) return []
      const target = binding.transcript.target
      // The canonical session keeps its identity when moved out of the archive.
      return migrated.get(keyOf(target)) && this.canReadSession(target, viewer) ? [target] : []
    })
  }
  archivedPeerThreadOwner(target: SessionRef) {
    if (!this.hasLegacyReceipts) return
    const row = this.db.prepare(`SELECT s.folder,s.archived FROM sessions s JOIN legacy_receipt_sessions r ON r.session=s.key
      WHERE s.key=?`).get(keyOf(target))
    if (row?.archived !== 1 || this.folderSource(String(row.folder)) !== 'archive') return
    const current = this.required(target)
    const home = this.nativeThread(target)
    if (home && home.nativeId !== target.id) return
    const supplier = home ? home.supplier ?? null : this.supplier(current.key) ?? null
    return { cwd: current.cwd, supplier, needsSupplier: !home && supplier === combinationSupplier }
  }
  bindLegacyPeerTaskThreads(sourceSha256: string, entries: LegacyPeerThreadBinding[], apply: boolean) {
    return this.atomic(() => {
      if (!this.nativeTakeover || !/^[a-f0-9]{64}$/.test(sourceSha256) ||
          !this.db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?').get('legacy-peer-task-history:' + sourceSha256)) {
        throw new ServiceError(409, '原节点任务历史尚未合入此工作区')
      }
      const original = this.db.prepare('SELECT native_threads FROM peer_task_hosted_history WHERE session=?')
      const other = this.db.prepare(`SELECT 1 FROM (
        SELECT session FROM native_threads WHERE native_id=$id
        UNION ALL SELECT session FROM native_thread_predecessors WHERE native_id=$id
        UNION ALL SELECT q.session FROM native_attempts a JOIN queue q ON q.id=a.id WHERE json_extract(a.data,'$.nativeId')=$id
        UNION ALL SELECT key AS session FROM sessions WHERE id=$id
      ) WHERE session LIKE $runtime AND session NOT IN ($target,$owner) LIMIT 1`)
      const queued = this.db.prepare('SELECT 1 FROM queue WHERE session=? LIMIT 1')
      const migrated = this.hasLegacyReceipts && this.db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?')
      const save = this.db.prepare('INSERT INTO peer_task_hosted_threads VALUES (?,?)')
      let available = 0, bound = 0, alreadyBound = 0, conflicts = 0, sharedOwners = 0
      const seen = new Set<string>()
      for (const entry of entries) {
        const { ai, id: nativeId } = entry.transcript.target
        const target = { ai, id: entry.session }
        const key = keyOf(target)
        const row = original.get(entry.session)
        const owner = entry.owner ? this.archivedPeerThreadOwner(entry.transcript.target) : undefined
        const ownerKey = owner ? keyOf(entry.transcript.target) : key
        if (!row || seen.has(keyOf(entry.transcript.target)) || JSON.parse(String(row.native_threads))[ai] !== nativeId ||
            (!entry.owner && entry.transcript.supplier !== null) || !this.isPeerTaskWorkspace(target)) {
          throw new ServiceError(409, '线程验封与旧节点任务对账不符')
        }
        seen.add(keyOf(entry.transcript.target))
        const current = this.required(target)
        const installed = this.importedPeerThreadBinding(target)
        const currentNative = this.nativeThread(target)
        const ownerMatches = owner?.cwd && !relative(owner.cwd, entry.cwd) && (entry.needsSupplier
          ? owner.needsSupplier && entry.transcript.supplier === null : owner.supplier === entry.transcript.supplier)
        if (installed && isDeepStrictEqual(installed, entry) &&
            (entry.owner ? migrated && migrated.get(keyOf(entry.transcript.target)) && !currentNative
              : currentNative?.nativeId === nativeId && !currentNative.supplier)) {
          alreadyBound++
          if (entry.owner) sharedOwners++
        } else if (installed || currentNative || !current.archived || queued.get(key) ||
          (entry.owner && !ownerMatches) || (current.cwd && current.cwd !== entry.cwd) ||
          other.get({ id: nativeId, runtime: ai + '/%', target: key, owner: ownerKey })) {
          conflicts++
        } else {
          available++
          if (owner) sharedOwners++
          if (!apply) continue
          this.pinWorkingDirectory(target, entry.cwd)
          if (!owner) this.saveNativeThread(key, nativeId, null)
          save.run(key, JSON.stringify(entry))
          bound++
        }
      }
      return { available, bound, alreadyBound, conflicts, sharedOwners }
    })
  }
  installLegacyPeerTaskHistory(sourceSha256: string, inputs: LegacyPeerTakeover[]) {
    return this.atomic(() => {
      if (!this.nativeTakeover || this.peerTaskTakeoverNode() || !/^[a-f0-9]{64}$/.test(sourceSha256)) {
        throw new ServiceError(409, '节点任务补迁要求已接管的宿主工作区')
      }
      const marker = 'legacy-peer-task-history:' + sourceSha256
      const previous = this.db.prepare("SELECT id FROM workspace_migrations WHERE id LIKE 'legacy-peer-task-history:%'").get()
      if (previous) {
        if (previous.id !== marker) throw new ServiceError(409, '当前工作区已登记另一份旧节点任务历史')
        return { sessions: 0, turns: 0, repeated: true }
      }
      const existingTask = this.db.prepare('SELECT 1 FROM peer_task_sessions WHERE id=?')
      const existingTurn = this.db.prepare('SELECT 1 FROM receipts WHERE id=? UNION SELECT 1 FROM messages WHERE id=? LIMIT 1')
      const existingRequest = this.db.prepare('SELECT 1 FROM peer_task_legacy_receipts WHERE request_id=?')
      const remember = this.db.prepare('INSERT INTO peer_task_hosted_history VALUES (?,?)')
      const knownThreads = new Map<string, string>()
      const checkedFolders = new Set<Harness>()
      let turns = 0
      for (const input of inputs) {
        const runtimes = new Set(input.turns.map(row => row.runtime))
        if (!runtimes.size) runtimes.add('codex')
        if (existingTask.get(input.id) || [...runtimes].some(ai => this.hasSession({ ai, id: input.id }))) {
          throw new ServiceError(409, '旧节点任务会话编号已占用')
        }
        for (const ai of runtimes) {
          if (checkedFolders.has(ai)) continue
          const folder = peerTaskFolder(ai)
          const current = this.db.prepare('SELECT harness FROM folders WHERE id=?').get(folder)
          if (current && (current.harness !== ai || this.sharing.owner(folder) || this.sharing.legacyDefault(folder) ||
              Object.values(this.sharing.read(folder)).some(members => members.length))) {
            throw new ServiceError(409, '节点任务历史要求仅管理员可见的接待分组')
          }
          checkedFolders.add(ai)
        }
        for (const turn of input.turns) {
          if ((turn.state !== 'completed' && turn.state !== 'failed') || turn.attempt || turn.merge ||
              existingTurn.get(turn.id, turn.id) || (turn.requestId && existingRequest.get(turn.requestId))) {
            throw new ServiceError(409, '旧节点任务存在未结算或冲突的轮次回执')
          }
        }
        // Preserve the original references without binding them to an unverified active profile.
        this.stageLegacyPeerTakeoverSession({ ...input, threads: {} }, knownThreads, true)
        remember.run(input.id, JSON.stringify(input.threads))
        turns += input.turns.length
      }
      this.db.prepare('INSERT INTO workspace_migrations VALUES (?)').run(marker)
      return { sessions: inputs.length, turns, repeated: false }
    })
  }
  stageLegacyPeerTakeover(node: string, inputs: Iterable<LegacyPeerTakeover>) {
    this.atomic(() => {
      if (this.owner || this.db.prepare('SELECT 1 FROM sessions LIMIT 1').get() || this.peerTaskTakeoverNode()) {
        throw new ServiceError(409, '只能在新建的原生工作区生成节点任务接管候选')
      }
      this.db.prepare('INSERT INTO peer_task_takeover VALUES (?)').run(node)
      const threads = new Map<string, string>()
      for (const input of inputs) this.stageLegacyPeerTakeoverSession(input, threads)
    })
  }
  private stageLegacyPeerTakeoverSession(input: LegacyPeerTakeover, threads: Map<string, string>, archived = false) {
    const runtimes = new Set(input.turns.map(row => row.runtime))
    const anchor = runtimes.values().next().value ?? 'codex'
    runtimes.add(anchor)
    const key = (ai: Harness) => keyOf({ ai, id: input.id })
    const bind = (ai: Harness, thread: string) => {
      const identity = keyOf({ ai, id: thread })
      const previous = threads.get(identity)
      if (previous && previous !== input.id) throw new ServiceError(409, '多个旧节点会话共享原生线程，须先对账')
      threads.set(identity, input.id)
    }
    for (const ai of runtimes) {
      const folder = peerTaskFolder(ai)
      this.ensureFolder(folder, '节点接待', ai, '#556f91')
      if (archived) this.db.prepare('INSERT OR IGNORE INTO folder_sharing VALUES (?,?)').run(folder, '')
      this.db.prepare(`INSERT INTO sessions (key,ai,id,folder,name,parent,updated,archived) VALUES (?,?,?,?,?,NULL,?,?)`).run(key(ai), ai, input.id, folder, input.title, input.updated, Number(archived))
      const thread = input.threads[ai]
      if (thread) {
        bind(ai, thread)
        this.saveNativeThread(key(ai), thread, null)
      }
    }
    this.db.prepare('INSERT INTO peer_task_sessions VALUES (?,?,?,?,?,?)')
      .run(input.id, key(anchor), input.title, JSON.stringify(input.requester), input.created, input.updated)
    const mergedParents = new Set(input.turns.flatMap(turn => turn.merge ? [turn.merge.parent] : []))
    for (const turn of input.turns) {
      if (turn.attempt?.nativeId) bind(turn.runtime, turn.attempt.nativeId)
      this.stageLegacyPeerTakeoverTurn(key(turn.runtime), input.id, turn, mergedParents.has(turn.id))
    }
    for (const turn of input.turns) {
      if (!turn.merge) continue
      this.db.prepare("INSERT INTO peer_task_merges VALUES (?,?,'accepted')").run(turn.id, turn.merge.parent)
      this.db.prepare('INSERT INTO queue_steered_messages (turn,message) VALUES (?,?)').run(turn.merge.parent, turn.id)
    }
  }
  private stageLegacyPeerTakeoverTurn(key: string, session: string, turn: LegacyPeerTakeover['turns'][number], mergedParent: boolean) {
    const { id, state, snapshot, runtime, model, requestId, created, started } = turn
    const text = String(snapshot.instruction)
    const request = { requester: snapshot.requester, request_type: snapshot.request_type, instruction: text,
      context: snapshot.context, runtime, model }
    const finished = state === 'completed' || state === 'failed' ? Math.round(Number(snapshot.finished_at ?? snapshot.updated_at) * 1000) : null
    const result = finished === null ? null : JSON.stringify({ status: state })
    this.db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(id, key, 'legacy-peer-task')
    this.db.prepare('INSERT INTO peer_task_turns VALUES (?,?,?,?,?,?,?,?)')
      .run(id, session, 'legacy-peer-task', JSON.stringify(request), created, started, result, finished)
    this.db.prepare('INSERT INTO peer_task_legacy_receipts VALUES (?,?,?)').run(id, requestId, JSON.stringify(snapshot))
    if (finished !== null || mergedParent || turn.merge) {
      this.db.prepare("INSERT INTO messages (id,session,role,text,created) VALUES (?,?,'user',?,?)")
        .run(id, key, turn.merge?.prompt ?? text, turn.merge ? started ?? created : created)
    }
    if (state === 'merged') return
    if (finished === null) {
      this.db.prepare(`INSERT INTO queue (id,session,text,attachments,state,error,created,sandbox) VALUES (?,?,?,'[]',?,?,?,?)`)
        .run(id, key, text, state, state !== 'uncertain' ? '' : legacyPeerTaskSelection(snapshot).runnable
          ? '旧轮次送达待核对' : '旧运行器或模型未确认', created, runtime === 'codex' ? 'read-only' : null)
      if (model) this.db.prepare('INSERT INTO queue_models (item,model) VALUES (?,?)').run(id, model)
      if (turn.attempt) this.saveNativeAttempt(id, turn.attempt)
      return
    }
    const reply = (snapshot.result_report as { final_message?: unknown } | null)?.final_message
    if (!turn.sharedReply && typeof reply === 'string' && reply) this.db.prepare("INSERT INTO messages (id,session,role,text,model,created) VALUES (?,?,'assistant',?,?,?)")
      .run(randomUUID(), key, reply, model ?? '', finished)
  }
  replayPeerTask(id: string, fingerprint: string, runtime?: Harness) {
    const receipt = this.db.prepare("SELECT fingerprint,json_extract(request,'$.runtime') AS runtime FROM peer_task_turns WHERE id=?").get(id)
    if (!receipt) return
    const turn = this.peerTask(id)!
    if (receipt.fingerprint !== fingerprint || (runtime && runtime !== receipt.runtime)) {
      throw new ServiceError(409, '消息编号已用于另一条提交')
    }
    return turn
  }
  runningPeerTask(session: string) {
    const row = this.db.prepare(`SELECT t.id,s.ai,s.id AS session FROM peer_task_turns t JOIN queue q ON q.id=t.id
      JOIN sessions s ON s.key=q.session WHERE t.session=? AND q.state='running'`).get(session)
    return row && { id: String(row.id), target: { ai: row.ai as Harness, id: String(row.session) } }
  }
  beginPeerMerge(id: string, parent: string) {
    return this.atomic(() => {
      const saved = this.db.prepare(`INSERT INTO peer_task_merges (turn,parent,state)
        SELECT child.id,parent.id,'sending' FROM peer_task_turns child JOIN peer_task_turns parent ON parent.session=child.session
        JOIN queue c ON c.id=child.id JOIN queue p ON p.id=parent.id
        WHERE child.id=? AND parent.id=? AND c.state='pending' AND p.state='running'`).run(id, parent)
      if (!saved.changes) return
      this.db.prepare("UPDATE queue SET state='uncertain',error='并入送达待确认' WHERE id=?").run(id)
      return this.peerTask(id)!
    })
  }
  finishPeerMerge(id: string, result: SteerResult, prompt: string) {
    this.atomic(() => {
      const merge = this.db.prepare(`SELECT m.parent,c.session AS source,p.session AS target FROM peer_task_merges m
        JOIN queue c ON c.id=m.turn JOIN queue p ON p.id=m.parent WHERE m.turn=? AND m.state='sending'
        AND c.state='uncertain' AND p.state='running'`).get(id)
      if (!merge) return
      if (result === 'unknown') {
        this.db.prepare("UPDATE peer_task_merges SET state='unknown' WHERE turn=?").run(id)
      } else if (result === 'rejected') {
        this.db.prepare('DELETE FROM peer_task_merges WHERE turn=?').run(id)
        this.db.prepare("UPDATE queue SET state='pending',error='' WHERE id=?").run(id)
      } else {
        const now = Date.now()
        this.db.prepare(`INSERT INTO messages (id,session,role,text,created,attachments) VALUES (?,?,'user',?,?,'[]')`)
          .run(id, merge.target!, prompt, now)
        this.db.prepare('INSERT INTO queue_steered_messages (turn,message) VALUES (?,?)').run(merge.parent!, id)
        this.db.prepare("UPDATE peer_task_merges SET state='accepted' WHERE turn=?").run(id)
        this.db.prepare('UPDATE peer_task_turns SET started=? WHERE id=?').run(now, id)
        if (merge.source !== merge.target) this.comments.moveQueued(id, String(merge.source), String(merge.target), id)
        this.comments.delivered(String(merge.target), id)
        this.db.prepare('DELETE FROM queue WHERE id=?').run(id)
        this.db.prepare('UPDATE sessions SET updated=? WHERE key IN (?,?)').run(now, merge.source!, merge.target!)
      }
    })
  }
  peerTaskSession(id: string, nodeId: string, history = false) {
    return peerTaskSession(this.db, id, nodeId, history)
  }
  listPeerTaskSessions(nodeId: string, limit: number) {
    return listPeerTaskSessions(this.db, nodeId, limit)
  }
  private hasPeerCancellation(id: string) {
    return this.hasPeerTaskCancellations && !!this.db.prepare('SELECT 1 FROM peer_task_cancellations WHERE turn=?').get(id)
  }
  requestPeerCancellation(id: string, running = false) {
    return this.atomic(() => {
      const turn = this.peerTask(id)
      if (!turn) return
      const row = this.db.prepare(`SELECT q.session,q.state,s.ai,s.id FROM queue q JOIN sessions s ON s.key=q.session WHERE q.id=?`).get(id)
      if (!row && turn.result_report === null && this.db.prepare("SELECT 1 FROM peer_task_merges WHERE turn=? AND state='accepted'").get(id)) {
        const now = Date.now()
        this.db.prepare('INSERT OR IGNORE INTO peer_task_cancellations VALUES (?,?)').run(id, now)
        completePeerTask(this.db, id, { error: peerCancellation }, now)
        return { turn: this.peerTask(id)! }
      }
      if (!row || (row.state !== 'pending' && row.state !== 'running')) return { turn }
      if (this.db.prepare(`SELECT 1 FROM queue_interrupt_guides WHERE interrupted IS NOT NULL AND (item=? OR interrupted=?)`).get(id, id)) {
        throw new ServiceError(409, '节点任务正在处理中断引导')
      }
      if (row.state === 'running' && !running) throw new ServiceError(409, '当前运行器未确认接管该轮')
      const target = { ai: row.ai as Harness, id: String(row.id) }
      const session = String(row.session)
      const final = this.nativeAttempt(id)?.final
      if (row.state === 'pending' && final) {
        this.saveSuccessfulReply(session, id, final)
        return { turn: this.peerTask(id)!, target }
      }
      this.db.prepare('INSERT OR IGNORE INTO peer_task_cancellations VALUES (?,?)').run(id, Date.now())
      if (row.state === 'pending') this.cancelPeerTaskQueue(session, id)
      return { turn: this.peerTask(id)!, target, abort: row.state === 'running' }
    })
  }
  finishPeerCancellation(target: SessionRef, id: string) {
    if (!this.hasPeerCancellation(id)) return false
    return this.atomic(() => {
      const key = keyOf(target)
      if (!this.db.prepare("SELECT 1 FROM queue WHERE id=? AND session=? AND state='running'").get(id, key)) return false
      const final = this.nativeAttempt(id)?.final
      if (final) this.saveSuccessfulReply(key, id, final)
      else this.cancelPeerTaskQueue(key, id)
      return true
    })
  }
  private cancelPeerTaskQueue(session: string, id: string) {
    const now = Date.now()
    completePeerTask(this.db, id, { error: peerCancellation }, now)
    this.db.prepare(`UPDATE native_threads SET reported_usage=NULL WHERE session=?
      AND EXISTS(SELECT 1 FROM peer_task_turns WHERE id=? AND started IS NOT NULL)`).run(session, id)
    this.db.prepare('DELETE FROM queue WHERE id=?').run(id)
    this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(now, session)
  }
  claim(now = Date.now(), held: readonly string[] = []): { target: SessionRef; item: QueuedRow; attempt?: NativeAttempt } | undefined {
    if (this.writeRehearsal) return
    return this.atomic(() => {
      const columns = 'q.*, qm.model, qm.effort, qm.item IS NOT NULL AS modelPinned'
      const item = (this.db.prepare(`SELECT ${columns} ${this.readyInterruptGuide} AND ${this.queueDue}<=? ORDER BY q.seq LIMIT 1`).get(now)
        ?? this.db.prepare(`SELECT ${columns} ${this.readyQueue}
        AND c.item IS NULL AND q.session NOT IN (SELECT value FROM json_each(?)) AND ${this.queueDue}<=$now ORDER BY q.goal,q.seq LIMIT 1`)
        .get({ now }, JSON.stringify(held))) as unknown as QueuedRow | undefined
      if (!item) return
      const target = this.db.prepare('SELECT ai,id FROM sessions WHERE key=?').get(item.session) as unknown as SessionRef
      const trigger = this.db.prepare('SELECT 1 FROM session_trigger_messages WHERE item=?').get(item.id)
      if (trigger && !this.nativeAttempt(item.id)) {
        item.supplier = this.supplier(item.session) ?? null
        item.model = this.model('session', item.session) ?? null
        item.effort = this.effort('session', item.session) ?? null
        this.db.prepare('UPDATE queue SET supplier=? WHERE id=?').run(item.supplier, item.id)
        if (item.model || item.effort) this.db.prepare('INSERT INTO queue_models (item,model,effort) VALUES (?,?,?)')
          .run(item.id, item.model, item.effort)
      }
      // A trigger may store effort alone. Resolve the supplier default until an actual model is pinned.
      if (trigger) item.modelPinned = Number(!!item.model)
      this.db.prepare(`UPDATE queue SET state='running',error='' WHERE id=?`).run(item.id)
      startPeerTask(this.db, item.id, now)
      this.db.prepare('UPDATE queue_policy SET token=NULL,editor=NULL,lease_until=NULL WHERE item=?').run(item.id)
      this.recordUserMessage(item)
      let attempt = this.recoverNative ? this.nativeAttempt(item.id) : undefined
      if (this.recoverNative && !attempt) {
        const thread = this.nativeThread(target)
        const imported = !thread && this.hasLegacyReceipts &&
          this.db.prepare('SELECT 1 FROM legacy_receipt_sessions WHERE session=?').get(item.session)
        attempt = imported
          ? { ...initialAttempt(), phase: 'migration', context: this.handoffContext(target, item.id, '') }
          : !thread && this.legacySupplierSettings(target)
          ? { ...initialAttempt(), phase: 'supplier', context: this.handoffContext(target, item.id, '') }
          : item.supplier === combinationSupplier ? initialAttempt()
          : thread && thread.supplier !== (item.supplier ?? undefined)
          ? { ...initialAttempt(), phase: 'supplier', context: this.handoffContext(target, item.id, '') }
          : initialAttempt(thread && { nativeId: thread.nativeId, priorUsage: thread.priorUsage })
      }
      if (attempt) this.saveNativeAttempt(item.id, attempt)
      return { target, item, attempt }
    })
  }
  applyNextQueueControl(now = Date.now(), catalogFor?: (ai: Harness, supplier?: string) => RuntimeModels | undefined,
    validateRuntime?: ControlRuntimeValidator): SessionRef | undefined {
    if (this.writeRehearsal) return
    return this.atomic(() => {
      const head = this.db.prepare(`SELECT q.id,q.session,q.supplier,c.kind,c.model,c.effort,c.reset_model,c.runtime,
        EXISTS(SELECT 1 FROM legacy_queue_resolutions r WHERE r.item=q.id) AS restored ${this.readyQueue}
        AND c.item IS NOT NULL AND ${this.queueDue}<=$now ORDER BY q.seq LIMIT 1`).get({ now })
      if (!head) return
      const session = String(head.session)
      const { ai, id } = this.db.prepare('SELECT ai,id FROM sessions WHERE key=?').get(session) as unknown as SessionRef
      const target = { ai, id }
      if (head.kind === 'model') {
        const model = String(head.model) || null
        const resetModel = head.reset_model === 1
        const effort = head.effort === null ? undefined : String(head.effort) || null
        const stored = head.runtime ? JSON.parse(String(head.runtime)) as QueueControlRuntime : undefined
        let runtime: MigratedControlRuntime | undefined
        const invalid = (error: string) => this.holdQueueControl(String(head.id), error, stored?.captured)
        if (stored) {
          try {
            if (!validateRuntime || !this.nativeTakeover) throw new ServiceError(422, '旧版运行设置未启用')
            // Owner-only modes on an existing session are still enforced on each actual turn.
            // Validate any permission or directory this control would newly apply.
            const changes = stored.captured ? {
              supplier: stored.supplier,
              cwd: stored.cwd === (this.required(target).cwd ?? null) ? undefined : stored.cwd,
              permissionMode: stored.permissionMode === (this.legacyPermissionForKey(session) ?? null) ? undefined : stored.permissionMode,
            } : stored
            runtime = validateRuntime(target, changes)
          } catch (error) {
            invalid(error instanceof Error ? error.message : '队列运行设置不可用')
            return target
          }
        }
        const previousSupplier = this.supplier(session)
        const supplier = runtime?.supplier !== undefined ? runtime.supplier ?? undefined
          : head.restored ? previousSupplier : typeof head.supplier === 'string' ? head.supplier : undefined
        const switchSupplier = runtime?.supplier !== undefined && supplier !== previousSupplier
        const catalog = catalogFor?.(ai, supplier)
        const nextModel = resetModel ? catalog?.defaultModel ?? null
          : model ?? (switchSupplier ? this.model('session', session) ?? catalog?.defaultModel ?? null : null)
        if ((head.restored || stored?.captured) && catalogFor) {
          const selected = nextModel ?? this.model('session', session) ?? catalog?.defaultModel
          if (!catalog || (selected && !catalog.models.includes(selected)) ||
              (effort && !effortLevels(catalog, selected).includes(effort))) {
            invalid('队列模型或思考强度未在接管运行器中开放')
            return target
          }
        }
        if (switchSupplier) {
          this.saveSessionSupplier(session, supplier ?? null)
          this.db.prepare(`UPDATE queue SET supplier=? WHERE session=? AND state='pending' AND supplier IS ?
            AND NOT EXISTS(SELECT 1 FROM queue_controls WHERE item=queue.id)
            AND NOT EXISTS(SELECT 1 FROM messages WHERE id=queue.id)`).run(supplier ?? null, session, previousSupplier ?? null)
        }
        if (runtime?.cwd !== undefined) this.applyLegacyWorkingDirectory(target, runtime.cwd)
        if (runtime?.permissionMode !== undefined) this.saveLegacyPermission(target, runtime.permissionMode)
        const options = nextModel && catalog ? effortLevels(catalog, nextModel) : undefined
        if (this.supplier(session) === supplier) {
          if (model !== null || resetModel) this.saveModel('session', session, model)
          if (effort !== undefined) this.saveEffort('session', session, effort)
          else if (options) {
            const previous = this.effort('session', session)
            if (previous && !options.includes(previous)) this.saveEffort('session', session, null)
          }
        }
        this.db.prepare(`INSERT INTO queue_models (item,model,effort,effort_override)
          SELECT q.id,CASE WHEN ? THEN ? ELSE m.model END,CASE
          WHEN m.effort_override=1 THEN m.effort WHEN ?=1 THEN ?
          WHEN ? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=m.effort) THEN NULL
          ELSE m.effort END,
          COALESCE(m.effort_override,0) FROM queue q LEFT JOIN queue_models m ON m.item=q.id
          WHERE q.session=? AND q.state='pending' AND q.supplier IS ?
          AND NOT EXISTS(SELECT 1 FROM queue_controls WHERE item=q.id)
          AND NOT EXISTS(SELECT 1 FROM messages WHERE id=q.id)
          ON CONFLICT(item) DO UPDATE SET model=excluded.model,effort=excluded.effort`)
          .run(Number(model !== null || resetModel || switchSupplier), nextModel, Number(effort !== undefined), effort ?? null,
            options ? JSON.stringify(options) : null, options ? JSON.stringify(options) : null, session, supplier ?? null)
      }
      this.recordControlSettlement(session, String(head.id), now)
      this.db.prepare('DELETE FROM queue WHERE id=?').run(head.id!)
      return { ai, id }
    })
  }
  private holdQueueControl(id: string, error: string, captured?: true) {
    // A newly captured control has made no delivery attempt. Retrying or removing it is safe.
    this.db.prepare('UPDATE queue SET state=?,error=? WHERE id=?').run(captured ? 'failed' : 'uncertain', error, id)
  }
  private applyLegacyWorkingDirectory(target: SessionRef, cwd: string | null) {
    const row = this.required(target)
    if ((row.cwd ?? null) === cwd) return
    if (cwd === null) this.db.prepare('DELETE FROM session_locations WHERE session=?').run(row.key)
    else this.db.prepare(`INSERT INTO session_locations VALUES (?,?) ON CONFLICT(session) DO UPDATE SET cwd=excluded.cwd`).run(row.key, cwd)
    this.rememberNativeThread(row.key)
    this.db.prepare('DELETE FROM native_threads WHERE session=?').run(row.key)
  }
  private readonly queueDue = 'MAX(COALESCE(a.due,0),COALESCE(p.not_before,0),COALESCE(p.lease_until,0),COALESCE(c.resume_at,0))'
  // Archived web sessions keep their original, operational folder. Imported and removed folders have their own write boundary.
  private readonly runtimeAvailableSql = `(s.archived=0 OR (
    NOT EXISTS (SELECT 1 FROM folder_sources fs WHERE fs.folder=s.folder)
    AND NOT EXISTS (SELECT 1 FROM folder_layout fl WHERE fl.folder=s.folder AND fl.removed=1)))`
  private readonly renewalQueueAllowed = `AND NOT EXISTS (SELECT 1 FROM session_renewals r
      WHERE r.source=q.session AND r.state='pending')
    AND NOT EXISTS (SELECT 1 FROM session_renewals r WHERE r.successor=q.session AND
      (r.state='failed' OR (r.turn<>q.id AND EXISTS (SELECT 1 FROM queue opening WHERE opening.id=r.turn))))`
  private readonly renewedSessionOpening = '(EXISTS (SELECT 1 FROM session_renewals r WHERE r.turn=q.id))'
  // A guide can pass the ordinary pause, but waits for the previous guide
  // and for any unresolved active turn in the same session.
  private readonly readyInterruptGuide = `FROM queue_interrupt_guides g JOIN queue q ON q.id=g.item
    JOIN sessions s ON s.key=q.session LEFT JOIN native_attempts a ON a.id=q.id
    LEFT JOIN queue_models qm ON qm.item=q.id LEFT JOIN queue_policy p ON p.item=q.id LEFT JOIN queue_controls c ON c.item=q.id
    WHERE g.interrupted IS NULL AND q.state='pending' AND ${this.runtimeAvailableSql} ${this.renewalQueueAllowed}
    AND NOT EXISTS (SELECT 1 FROM queue_interrupt_guides other JOIN queue previous ON previous.id=other.item
      WHERE other.session=q.session AND previous.seq<q.seq)
    AND NOT EXISTS (SELECT 1 FROM queue blocked WHERE blocked.session=q.session AND
      (blocked.state='running' OR (blocked.state='uncertain' AND NOT EXISTS
        (SELECT 1 FROM queue_interrupt_guides queued WHERE queued.item=blocked.id))))`
  // Preserve the legacy outbox order among due messages. A future ordinary
  // submission cannot hold up an immediate message, while retries and controls can.
  private get queueHeads() {
    // 权重高的先投递；同权重仍按原队列位置，保证只改顺序不乱序。
    const rank = this.hasQueueWeight
      ? `(earlier.weight > q.weight OR (earlier.weight = q.weight AND
         COALESCE(CASE WHEN other.id IS NULL THEN ep.position END,earlier.seq)
          < COALESCE(CASE WHEN reception.id IS NULL THEN p.position END,q.seq)))`
      : `COALESCE(CASE WHEN other.id IS NULL THEN ep.position END,earlier.seq)
          < COALESCE(CASE WHEN reception.id IS NULL THEN p.position END,q.seq)`
    return `FROM queue q JOIN sessions s ON s.key=q.session LEFT JOIN native_attempts a ON a.id=q.id
    LEFT JOIN queue_models qm ON qm.item=q.id
    LEFT JOIN queue_policy p ON p.item=q.id LEFT JOIN queue_pauses hold ON hold.session=q.session
    LEFT JOIN queue_autoplan auto ON auto.session=q.session
    LEFT JOIN queue_controls c ON c.item=q.id
    LEFT JOIN peer_task_turns reception ON reception.id=q.id
    WHERE q.state='pending' AND ${this.runtimeAvailableSql} ${this.renewalQueueAllowed}
    AND (${this.renewedSessionOpening} OR (hold.session IS NULL
    AND NOT EXISTS (SELECT 1 FROM queue_interrupt_guides g WHERE g.session=q.session) AND NOT EXISTS
      (SELECT 1 FROM queue earlier LEFT JOIN queue_policy ep ON ep.item=earlier.id
        LEFT JOIN native_attempts previousAttempt ON previousAttempt.id=earlier.id
        LEFT JOIN queue_controls previousControl ON previousControl.item=earlier.id
        LEFT JOIN peer_task_turns other ON other.id=earlier.id WHERE earlier.session=q.session AND
        (earlier.goal<q.goal OR (earlier.goal=q.goal AND ${rank}))
        AND (reception.id IS NULL OR other.finished IS NULL)
        AND earlier.state IN ('pending','failed','uncertain')
        AND (earlier.state<>'pending' OR COALESCE(ep.not_before,0)<=$now OR previousAttempt.id IS NOT NULL
          OR previousControl.item IS NOT NULL OR other.id IS NOT NULL OR reception.id IS NOT NULL OR q.goal=1))))
    AND (reception.id IS NULL OR NOT EXISTS (SELECT 1 FROM peer_task_turns previous JOIN queue prior ON prior.id=previous.id
      WHERE previous.session=reception.session AND previous.finished IS NULL AND prior.session<>q.session
      AND (prior.state='running' OR (prior.seq<q.seq AND prior.state IN ('pending','failed','uncertain')))))
    AND (c.item IS NULL OR c.kind<>'pause' OR c.resume_at IS NOT NULL)`
  }
  private get readyQueue() {
    return `${this.queueHeads}
    AND NOT EXISTS (SELECT 1 FROM queue running WHERE running.session=q.session AND running.state='running')`
  }

  nextAttemptAt(held: readonly string[] = [], now = Date.now()): number | undefined {
    if (this.writeRehearsal) return
    const row = this.db.prepare(`SELECT MIN(${this.queueDue}) AS due ${this.readyQueue}
      AND (c.item IS NOT NULL OR q.session NOT IN (SELECT value FROM json_each(?)))`).get({ now }, JSON.stringify(held))
    const guide = this.db.prepare(`SELECT MIN(${this.queueDue}) AS due ${this.readyInterruptGuide}`).get()
    const deadlines = [row?.due, guide?.due].filter((value): value is number => typeof value === 'number')
    return deadlines.length ? Math.min(...deadlines) : undefined
  }

  armGoal(target: SessionRef, nativeId: string, now = Date.now(), permission?: GoalPermission) {
    const session = keyOf(target)
    this.atomic(() => {
      // 上一轮未送达的失败续跑项会挡住新的续跑，恢复目标时由本轮取代。
      this.db.prepare(`DELETE FROM queue WHERE session=? AND goal=1 AND state='failed'
        AND NOT EXISTS (SELECT 1 FROM native_attempts a WHERE a.id=queue.id AND json_extract(a.data,'$.accepted')=1)`)
        .run(session)
      // 恢复目标时带上发起人的运行权限；未传权限则保留已记录的上下文。
      this.db.prepare(`INSERT INTO goal_wakes(session,native_id,generation,due,sandbox,native_permission,approval_actor,approval_shared)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(session) DO UPDATE SET native_id=excluded.native_id,generation=excluded.generation,
        due=excluded.due,rounds=0,held=0,
        sandbox=COALESCE(excluded.sandbox,sandbox),
        native_permission=COALESCE(excluded.native_permission,native_permission),
        approval_actor=COALESCE(excluded.approval_actor,approval_actor),
        approval_shared=CASE WHEN excluded.native_permission IS NULL THEN approval_shared ELSE excluded.approval_shared END`)
        .run(session, nativeId, randomUUID(), now + this.goalInterval(session), permission?.sandbox ?? null,
          permission?.nativePermission ?? null, permission?.approvalActor ?? null, Number(!!permission?.approvalShared))
    })
  }

  private goalInterval(session: string) {
    return Number(this.db.prepare('SELECT interval_ms FROM goal_cadences WHERE session=?').get(session)?.interval_ms ?? goalDelay)
  }

  goalContinuationHeld(target: SessionRef) {
    return !!this.db.prepare('SELECT 1 FROM goal_wakes WHERE session=? AND held=1').get(keyOf(target))
  }

  clearGoalWake(target: SessionRef, generation?: string) {
    this.atomic(() => {
      const session = keyOf(target)
      const removed = this.db.prepare('DELETE FROM goal_wakes WHERE session=? AND (? IS NULL OR generation=?)')
        .run(session, generation ?? null, generation ?? null)
      if (removed.changes) this.db.prepare(`DELETE FROM queue WHERE session=? AND goal=1 AND state='pending'
        AND NOT EXISTS (SELECT 1 FROM native_attempts a WHERE a.id=queue.id)`).run(session)
    })
  }

  private readonly eligibleGoalWakes = `FROM goal_wakes g JOIN sessions s ON s.key=g.session
    JOIN native_threads t ON t.session=g.session AND t.native_id=g.native_id
    WHERE s.ai='codex' AND ${this.runtimeAvailableSql} AND g.held=0 AND g.rounds<${goalRoundLimit}
      AND NOT EXISTS (SELECT 1 FROM queue_pauses WHERE session=g.session)
      AND NOT EXISTS (SELECT 1 FROM queue WHERE session=g.session)`

  nextGoalWake(held: readonly string[]): GoalWake | undefined {
    if (!this.recoverNative || this.writeRehearsal) return
    const row = this.db.prepare(`SELECT s.id,g.native_id,t.supplier,g.generation,g.due ${this.eligibleGoalWakes}
      AND g.session NOT IN (SELECT value FROM json_each(?)) ORDER BY g.due,g.session LIMIT 1`).get(JSON.stringify(held))
    if (row) return { target: { ai: 'codex', id: String(row.id) }, nativeId: String(row.native_id),
      supplier: typeof row.supplier === 'string' ? row.supplier : undefined, generation: String(row.generation), due: Number(row.due) }
  }

  deferGoalWake(wake: GoalWake, due: number) {
    this.db.prepare('UPDATE goal_wakes SET due=? WHERE session=? AND generation=?')
      .run(due, keyOf(wake.target), wake.generation)
  }

  enqueueGoalWake(wake: GoalWake, goal: ThreadGoal, prompt: string, now = Date.now()) {
    if (goal.threadId !== wake.nativeId || goal.status !== 'active') return
    return this.atomic(() => {
      const session = keyOf(wake.target)
      const current = this.db.prepare(`SELECT g.sandbox,g.native_permission,g.approval_actor,g.approval_shared ${this.eligibleGoalWakes}
        AND g.session=? AND g.generation=? AND g.due<=? AND t.supplier IS ?`)
        .get(session, wake.generation, now, wake.supplier ?? null)
      if (!current) return
      const id = randomUUID()
      // 会话权限可能在目标挂起期间被修改，只有仍与保存上下文一致时才沿用原生权限。
      const nativePermission = current.native_permission && current.approval_actor &&
        this.legacyPermissionMode(wake.target) === current.native_permission ? current.native_permission : null
      this.db.prepare(`INSERT INTO queue (id,session,text,attachments,state,created,supplier,sandbox,approval_actor,approval_shared,native_permission,goal)
        VALUES (?,?,?,'[]','pending',?,?,?,?,?,?,1)`).run(id, session, prompt, now, wake.supplier ?? null,
        current.sandbox ?? null, nativePermission ? current.approval_actor ?? null : null,
        Number(!!nativePermission && !!current.approval_shared), nativePermission)
      const initialModel = this.hostedGoalProof()?.bindings.find(row => row.goal.threadId === wake.nativeId &&
        row.supplier === (wake.supplier ?? null) && keyOf(row.target) === session)?.historicalModel
      const model = this.model('session', session) ?? initialModel
      const effort = this.effort('session', session)
      if (model || effort) this.db.prepare('INSERT INTO queue_models (item,model,effort) VALUES (?,?,?)')
        .run(id, model ?? null, effort ?? null)
      this.db.prepare('UPDATE goal_wakes SET rounds=rounds+1,due=? WHERE session=?').run(now + this.goalInterval(session), session)
      return id
    })
  }
  private nativeAttempt(id: string): NativeAttempt | undefined {
    const row = this.db.prepare('SELECT data FROM native_attempts WHERE id=?').get(id)
    if (!row) return
    const { claudeApprovals, ...attempt } = JSON.parse(row.data as string) as NativeAttempt & { claudeApprovals?: boolean }
    if (attempt.toolApprovals === undefined && typeof claudeApprovals === 'boolean') attempt.toolApprovals = claudeApprovals
    return attempt
  }
  private deliveryEvidence(id: string, attempt: NativeAttempt | undefined, head: boolean, goal = false): DeliveryEvidence {
    const checkpoint = attempt?.final ? 'final' : attempt?.accepted ? 'accepted' : attempt?.nativeId ? 'thread-created' : 'unverified'
    const decisions: DeliveryDecision[] = ['discard']
    const legacy = this.hasPeerTaskLegacyReceipts && this.db.prepare('SELECT snapshot FROM peer_task_legacy_receipts WHERE turn=?').get(id)
    if (checkpoint === 'final') decisions.unshift('save-final')
    else if (!goal && !this.hasPeerCancellation(id) && (!legacy || legacyPeerTaskSelection(JSON.parse(String(legacy.snapshot))).runnable)) {
      if (checkpoint === 'accepted' && attempt?.nativeId && this.recoverNative) decisions.unshift('resume-delivered')
      else if (checkpoint !== 'accepted') decisions.unshift('retry-undelivered')
    }
    return { checkpoint, nativeId: attempt?.nativeId, revision: this.deliveryRevision(id), decisions: head ? decisions : [] }
  }
  private deliveryRevision(id: string) {
    return this.hasReconciliations
      ? Number(this.db.prepare('SELECT MAX(seq) AS seq FROM queue_reconciliations WHERE item=?').get(id)?.seq ?? 0) : 0
  }
  private legacyDeliveryEvidence(target: SessionRef, item: QueuedRow, head: boolean): DeliveryEvidence | undefined {
    if (!this.nativeTakeover) return
    return this.sealedLegacyDeliveryEvidence(target, item, head)
  }
  private sealedLegacyDeliveryEvidence(target: SessionRef, item: QueuedRow, head: boolean): DeliveryEvidence | undefined {
    if (!item.legacy_outbox) return
    const row = JSON.parse(item.legacy_outbox) as NonNullable<QueueItem['legacy']>
    const stateJson = this.db.prepare('SELECT data FROM legacy_outbox_state WHERE session=?').get(item.session)?.data
    const state = typeof stateJson === 'string' ? JSON.parse(stateJson) as LegacyOutboxState : undefined
    const turnCheckpoint = this.hasLegacyCheckpoints &&
      this.db.prepare('SELECT 1 FROM legacy_turn_checkpoints WHERE session=?').get(item.session)
    if (!state?.hasDeliveryMetadata || row.channel !== 'chat') return
    // Even when the old source cannot prove that a turn was undelivered, the
    // head must remain actionable. Otherwise a migrated uncertain item blocks
    // the queue forever because the UI has no evidence button to open.
    const decisions: DeliveryDecision[] = head && !row.editing ? ['discard'] : []
    const receipt = this.db.prepare("SELECT delivered FROM legacy_submission_keys WHERE session=? AND id=? AND source='outbox'")
      .get(item.session, row.id)
    const settled = !state.failedTurn && !turnCheckpoint &&
      (state.turnStatus === null || state.turnStatus === 'completed') &&
      (state.manualPaused || state.sourceStopped)
    if (!settled) {
      return { checkpoint: receipt?.delivered === 1 ? 'accepted' : 'unverified',
        revision: this.deliveryRevision(item.id), decisions }
    }
    const sourceRequest = this.db.prepare('SELECT receipt_request FROM legacy_outbox_items WHERE item=?').get(item.id)?.receipt_request
    const matchingRequest = row.requestId && sourceRequest === row.requestId &&
      !this.db.prepare("SELECT 1 FROM legacy_submission_keys WHERE session=? AND id=? AND source='chat'").get(item.session, row.requestId)
    // Legacy sends through session settings, but special prompts and previous launches need their own evidence.
    const control = migratedQueueControl(item, row)
    const trigger = legacyTriggerOptions(row)
    const triggerReady = trigger && row.state === 'pending' && item.attachments === '[]' &&
      !this.db.prepare('SELECT 1 FROM session_trigger_messages WHERE name=?').get(trigger.name)
    const supported = row.kind === 'message' ? row.state !== 'uncertain' : row.state === 'pending' && !!control
    const guide = row.steer && row.kind === 'message' && state.sourceStopped && row.state === 'pending' &&
      !trigger && !this.db.prepare('SELECT 1 FROM queue_policy WHERE item=? AND not_before IS NOT NULL').get(item.id)
    const proven = supported && (!row.steer || guide) && !row.editing && !row.sentAt && matchingRequest &&
      (receipt?.delivered === 0 || (receipt?.delivered === null && row.state === 'pending')) &&
      (!Object.keys(row.options ?? {}).length || triggerReady) &&
      (control?.kind === 'pause' || !state.settings.resource || !!this.legacySupplierSettings(target))
    if (proven) decisions.unshift('restore-queue')
    return { checkpoint: receipt?.delivered === 1 ? 'accepted' : proven ? 'undelivered' : 'unverified',
      revision: this.deliveryRevision(item.id), decisions }
  }
  private restoreLegacyQueueItem(session: string, item: QueuedRow, source: NonNullable<QueueItem['legacy']>,
    catalogFor?: (supplier?: string) => RuntimeModels | undefined) {
    const supplier = this.supplier(session)
    const model = this.model('session', session) ?? catalogFor?.(supplier)?.defaultModel
    const effort = this.effort('session', session)
    const control = migratedQueueControl(item, source)
    const trigger = legacyTriggerOptions(source)
    if (source.steer) {
      this.db.prepare('INSERT INTO queue_interrupt_guides (session,item,interrupted) VALUES (?,?,NULL)').run(session, item.id)
    }
    this.db.prepare("UPDATE queue SET state='pending',supplier=?,error='' WHERE id=?").run(supplier ?? null, item.id)
    if (control) this.persistQueueControl(item.id, control)
    else if (trigger) this.db.prepare('INSERT INTO session_trigger_messages VALUES (?,?)').run(item.id, trigger.name)
    else if (model || effort) this.db.prepare('INSERT INTO queue_models (item,model,effort) VALUES (?,?,?)').run(item.id, model ?? null, effort ?? null)
    this.db.prepare('DELETE FROM legacy_outbox_items WHERE item=?').run(item.id)
  }
  reconcileDelivery(target: SessionRef, id: string, decision: DeliveryDecision, revision: number, note: string, viewer?: Viewer,
    catalogFor?: (ai: Harness, supplier?: string) => RuntimeModels | undefined) {
    this.atomic(() => {
      const session = this.queueSession(target, viewer)
      const nextLegacyReview = this.nativeTakeover && decision === 'restore-queue' &&
        !!this.db.prepare('SELECT 1 FROM queue_pauses WHERE session=?').get(session)
      const item = this.db.prepare(`SELECT q.*,g.interrupted,c.runtime AS control_runtime${this.hasLegacyOutbox ? ',l.data AS legacy_outbox' : ''}
        FROM queue q LEFT JOIN queue_policy p ON p.item=q.id
        LEFT JOIN queue_interrupt_guides g ON g.item=q.id
        LEFT JOIN queue_controls c ON c.item=q.id
        ${this.hasLegacyOutbox ? 'LEFT JOIN legacy_outbox_items l ON l.item=q.id' : ''} WHERE q.session=?
        ${nextLegacyReview ? "AND NOT (q.state='pending' AND EXISTS(SELECT 1 FROM legacy_queue_resolutions r WHERE r.item=q.id))" : ''}
        ORDER BY (g.item IS NOT NULL) DESC,${this.hasQueueWeight ? 'q.weight DESC,' : ''}COALESCE(p.position,q.seq),q.seq LIMIT 1`).get(session) as unknown as QueuedRow | undefined
      if (!item || item.id !== id || item.state !== 'uncertain' || item.interrupted) throw new ServiceError(409, '只可处理队首待确认的投递')
      const attempt = this.nativeAttempt(id)
      const evidence = item.legacy_outbox ? this.legacyDeliveryEvidence(target, item, true) : this.deliveryEvidence(id, attempt, true, !!item.goal)
      if (!evidence) throw new ServiceError(409, '旧版队列仅供对账')
      if (revision !== evidence.revision) throw new ServiceError(409, '投递记录已更新，请重新核对')
      if (!evidence.decisions.includes(decision)) throw new ServiceError(409, '此操作与已保存的投递证据不符')
      const source = item.legacy_outbox ? JSON.parse(item.legacy_outbox) as NonNullable<QueueItem['legacy']> : undefined
      if (source) {
        this.db.prepare('INSERT INTO legacy_queue_resolutions VALUES (?,?,?)').run(id, source.id, source.requestId ?? null)
      }
      if (decision === 'save-final') {
        this.recordUserMessage(item)
        this.saveSuccessfulReply(session, id, attempt!.final!)
      } else if (decision === 'discard') {
        if (this.hasPeerCancellation(id)) this.cancelPeerTaskQueue(session, id)
        else {
          completePeerTask(this.db, id, { error: '已人工放弃待核对的投递' }, Date.now())
          this.recordControlSettlement(session, id, Date.now(), true)
          const trigger = source && evidence.checkpoint === 'undelivered' ? legacyTriggerOptions(source) : undefined
          if (trigger) this.recordTriggerCancellation(session, id, Date.now(), trigger.name)
          this.db.prepare('DELETE FROM queue WHERE id=?').run(id)
        }
      } else if (decision === 'restore-queue') {
        this.restoreLegacyQueueItem(session, item, source!, supplier => catalogFor?.(target.ai, supplier))
        this.db.prepare('INSERT OR IGNORE INTO queue_pauses VALUES (?)').run(session)
      } else {
        this.db.prepare("DELETE FROM peer_task_merges WHERE turn=? AND state='unknown'").run(id)
        if (attempt) this.saveNativeAttempt(id, { ...attempt, retries: 0, priorUsage: undefined, dueAt: attempt.modelBlocked ? attempt.dueAt : 0 })
        this.db.prepare("UPDATE queue SET state='pending',error='' WHERE id=?").run(id)
        this.db.prepare('UPDATE queue_policy SET token=NULL,editor=NULL,lease_until=NULL WHERE item=?').run(id)
      }
      const now = Date.now()
      this.db.prepare('INSERT INTO queue_reconciliations (session,item,decision,actor,note,created) VALUES (?,?,?,?,?,?)')
        .run(session, id, decision, viewer?.id ?? '', note, now)
      this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(now, session)
    })
  }
  deliveryDecisions(target: SessionRef, viewer?: Viewer) {
    this.requireSessionRole(target, 'read', viewer)
    if (!this.hasReconciliations) return []
    return this.db.prepare(`SELECT d.item,d.decision,d.actor,d.note,d.created AS createdAt
      ${this.nativeTakeover ? ',l.source_item AS sourceItem,l.source_request AS sourceRequest' : ''} FROM queue_reconciliations d
      ${this.nativeTakeover ? 'LEFT JOIN legacy_queue_resolutions l ON l.item=d.item' : ''}
      WHERE d.session=? ORDER BY d.seq DESC LIMIT 50`).all(keyOf(target))
  }
  private commentSubject(target: SessionRef, item: string, minimum: FolderRole, viewer?: Viewer): [string, CommentPage['phase']] {
    const row = this.required(target)
    this.requireFolderRole(row.folder, minimum, viewer)
    if (minimum === 'edit' && !this.runtimeAvailable(target)) throw new ServiceError(409, '会话的评论只读')
    const session = row.key
    const queued = this.db.prepare(`SELECT q.id${this.hasQueueControls ? ',c.kind' : ''} FROM queue q
      ${this.hasQueueControls ? 'LEFT JOIN queue_controls c ON c.item=q.id' : ''} WHERE q.id=? AND q.session=?`).get(item, session)
    if (queued && !queued.kind) return [session, 'queue']
    if (!queued && this.db.prepare('SELECT 1 FROM messages WHERE id=? AND session=?').get(item, session)) return [session, 'history']
    throw new ServiceError(404, '消息不存在或不可评论')
  }
  listComments(target: SessionRef, item: string, offset = 0, viewer?: Viewer) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ServiceError(400, '评论分页参数无效')
    const [session, phase] = this.commentSubject(target, item, 'read', viewer)
    return this.comments.page(session, item, phase, offset)
  }
  feedbackSnapshot(target: SessionRef, item: string, id: string, viewer?: Viewer) {
    const [session, phase] = this.commentSubject(target, item, 'read', viewer)
    const snapshot = this.comments.snapshot(session, item, phase, id)
    if (!snapshot) throw new ServiceError(404, '该评论没有已保存的上下文')
    return snapshot
  }
  listCollection(query: CollectionQuery, offset: number, viewer?: Viewer) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ServiceError(400, '收藏分页参数无效')
    return this.collection.page(query, offset, this.collectionFolders(viewer))
  }

  feedbackTaxonomy(viewer?: Viewer): FeedbackTaxonomy {
    const editable = this.collectionFolders(viewer, this.db, this.sharing, 'edit')
    return { categories: this.taxonomyCatalog.list(), tags: this.comments.tags(this.collectionFolders(viewer)),
      categoriesWritable: !this.readOnly && (!viewer || viewer.superuser), tagsWritable: !this.readOnly && editable?.length !== 0 }
  }

  saveFeedbackCategory(key: string | undefined, data: { label?: unknown; description?: unknown; archived?: unknown }, viewer?: Viewer) {
    if (this.readOnly || (viewer && !viewer.superuser)) throw new ServiceError(403, '需要工作区管理权限')
    return this.atomic(() => this.taxonomyCatalog.save(key, data))
  }

  renameFeedbackTag(old: unknown, value: unknown, viewer?: Viewer) {
    if (this.readOnly) throw new ServiceError(403, '此工作区只读')
    const source = typeof old === 'string' ? old.trim() : ''
    const targets = typeof value === 'string' && value.length <= 250 ? splitFeedbackTags(value) : []
    if (!source || [...source].length > 40 || /[,，、]/.test(source) || !targets.length) throw new ServiceError(400, '标签名称无效')
    return this.atomic(() => {
      const folders = this.collectionFolders(viewer, this.db, this.sharing, 'edit')
      if (folders?.length === 0) throw new ServiceError(403, '没有可编辑的分组')
      return this.comments.renameTag(source, targets, folders)
    })
  }

  *exportFeedback(query: CollectionQuery, viewer?: Viewer): IterableIterator<Buffer> {
    if (this.path === ':memory:') {
      // An isolated in-memory workspace has no second connection to hold a read snapshot.
      yield* [...this.collection.exportFeedback(query, this.collectionFolders(viewer))]
      return
    }
    const db = new DatabaseSync(this.path, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout=5000; BEGIN')
      const folders = this.collectionFolders(viewer, db, new FolderAccess(db, this.restricted))
      yield* new MessageCollection(db).exportFeedback(query, folders)
    } finally { db.close() }
  }

  private collectionFolders(viewer?: Viewer, db = this.db, sharing = this.sharing, minimum: FolderRole = 'read') {
    if (!viewer || viewer.superuser) return undefined
    return db.prepare('SELECT id FROM folders').all().map(row => String(row.id)).filter(id => {
      const role = sharing.role(id, viewer)
      return role && folderRoles.indexOf(role) <= folderRoles.indexOf(minimum)
    })
  }

  setFavorite(target: SessionRef, item: string, favorite: boolean, viewer?: Viewer) {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      if (!this.db.prepare('SELECT 1 FROM messages WHERE session=? AND id=?').get(row.key, item)) {
        throw new ServiceError(404, '原消息不存在')
      }
      return this.collection.set(item, favorite)
    })
  }
  setWatched(target: SessionRef, item: string, watched: boolean, viewer?: Viewer) {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      if (!this.hasWatches) throw new ServiceError(409, '当前数据不支持关注消息')
      const exists = this.db.prepare(`SELECT 1 FROM queue WHERE session=? AND id=?
        UNION ALL SELECT 1 FROM messages WHERE session=? AND id=?`).get(row.key, item, row.key, item)
      if (!exists) throw new ServiceError(404, '消息不存在')
      if (watched) {
        this.db.prepare('INSERT INTO message_watches(session,item,created) VALUES (?,?,?) ON CONFLICT(session,item) DO NOTHING')
          .run(row.key, item, Date.now())
      } else {
        this.db.prepare('DELETE FROM message_watches WHERE session=? AND item=?').run(row.key, item)
      }
      return { watched }
    })
  }
  saveComment(target: SessionRef, item: string, data: { remark: string; tag: string; feedback?: unknown }, id?: string, viewer?: Viewer) {
    if (typeof data.remark !== 'string' || data.remark.length > commentTextLimit || typeof data.tag !== 'string' || data.tag.length > 250) {
      throw new ServiceError(400, '评论或标签无效')
    }
    const remark = data.remark.trim()
    const feedback = feedbackDetails(data.feedback)
    if (data.feedback !== undefined && !feedback) throw new ServiceError(400, '反馈字段无效')
    if (!id && !remark && !hasFeedback(feedback)) throw new ServiceError(400, '评论或反馈不能为空')
    const tag = feedbackTagText(splitFeedbackTags(data.tag))
    return this.atomic(() => {
      const [session, phase] = this.commentSubject(target, item, 'edit', viewer)
      if (feedback && phase !== 'history') throw new ServiceError(409, '消息送达后可填写反馈')
      if (feedback?.kind) {
        const message = this.db.prepare('SELECT role FROM messages WHERE session=? AND id=?').get(session, item)
        if (message?.role !== (feedback.kind === 'dislike' ? 'assistant' : 'user')) {
          throw new ServiceError(400, '回复可点踩，提问可标记问题线索')
        }
      }
      if (feedback?.categories.length) {
        const known = new Set(this.taxonomyCatalog.list().map(row => row.key))
        if (id) for (const key of this.comments.assignedCategories(session, item, phase, id)) known.add(key)
        if (feedback.categories.some(key => !known.has(key))) throw new ServiceError(400, '反馈类别不存在')
      }
      if (!id) return this.comments.add(session, item, phase, remark, tag, viewer?.name ?? '', feedback)
      if (!this.comments.edit(session, item, phase, id, remark, tag, feedback)) throw new ServiceError(404, '这条评论不属于此消息')
      return null
    })
  }
  removeComment(target: SessionRef, item: string, id: string, viewer?: Viewer) {
    return this.atomic(() => {
      const [session, phase] = this.commentSubject(target, item, 'edit', viewer)
      if (!this.comments.remove(session, item, phase, id)) throw new ServiceError(404, '这条评论不属于此消息')
    })
  }
  saveNativeAttempt(id: string, attempt: NativeAttempt) {
    this.db.prepare(`INSERT INTO native_attempts (id,due,data) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET due=excluded.due,data=excluded.data`).run(id, attempt.dueAt, JSON.stringify(attempt))
  }
  combinationActive(target: SessionRef, model: string) {
    return this.db.prepare('SELECT supplier FROM combination_active WHERE session=? AND model=?')
      .get(keyOf(target), model)?.supplier as string | null | undefined
  }
  combinationPending(target: SessionRef, model: string) {
    return this.db.prepare('SELECT supplier FROM combination_pending WHERE session=? AND model=?')
      .get(keyOf(target), model)?.supplier as string | null | undefined
  }
  setCombinationPending(target: SessionRef, model: string, supplier: string | null, viewer?: Viewer) {
    this.atomic(() => {
      const key = this.queueSession(target, viewer)
      if (this.supplier(key) !== combinationSupplier) throw new ServiceError(409, '会话未选用组合供应')
      this.db.prepare(`INSERT INTO combination_pending VALUES (?,?,?)
        ON CONFLICT(session,model) DO UPDATE SET supplier=excluded.supplier`).run(key, model, supplier)
    })
  }
  private saveLegacyPermission(session: SessionRef, mode?: string | null) {
    if (mode === null) this.db.prepare('DELETE FROM legacy_session_permissions WHERE session=?').run(keyOf(session))
    else if (mode) this.db.prepare(`INSERT INTO legacy_session_permissions VALUES (?,?)
      ON CONFLICT(session) DO UPDATE SET mode=excluded.mode`).run(keyOf(session), mode)
  }
  legacyPermissionMode(target: SessionRef) {
    return this.legacyPermissionForKey(keyOf(target))
  }
  setSessionPermission(target: SessionRef, mode: string | null) {
    this.saveLegacyPermission(target, mode)
  }
  hostedLegacyPermission(target: SessionRef) {
    return this.nativeTakeover ? this.legacyPermissionMode(target) : undefined
  }
  private legacyPermissionForKey(session: string) {
    if (!this.hasLegacySessionPermissions) return
    return this.db.prepare('SELECT mode FROM legacy_session_permissions WHERE session=?').get(session)?.mode as string | undefined
  }
  legacySupplierSettings(target: SessionRef): LegacySessionSupplier | undefined {
    const data = this.hasLegacySuppliers && this.db.prepare('SELECT data FROM legacy_supplier_sessions WHERE session=?').get(keyOf(target))?.data
    return typeof data === 'string' ? JSON.parse(data) : undefined
  }
  assignCombinationChannel(target: SessionRef, model: string, id: string, attempt: NativeAttempt, consumePending: boolean) {
    this.atomic(() => {
      this.saveNativeAttempt(id, attempt)
      if (consumePending) this.db.prepare('DELETE FROM combination_pending WHERE session=? AND model=?').run(keyOf(target), model)
    })
  }
  combinationFailure(ai: Harness, supplier: string | null) {
    return this.db.prepare('SELECT due,observed FROM combination_exhausted WHERE ai=? AND supplier=?')
      .get(ai, supplier ?? '') as { due: number; observed: number | null } | undefined
  }
  combinationPolicy(ai: Harness): unknown {
    const saved = this.db.prepare('SELECT policy FROM combination_policies WHERE ai=?').get(ai)
    return typeof saved?.policy === 'string' ? JSON.parse(saved.policy) : undefined
  }
  saveCombinationPolicy(ai: Harness, policy: CombinationPolicy) {
    this.atomic(() => {
      this.db.prepare(`INSERT INTO combination_policies (ai,policy) VALUES (?,?)
        ON CONFLICT(ai) DO UPDATE SET policy=excluded.policy`).run(ai, JSON.stringify(policy))
      this.wakeSupplierRetries(ai)
    })
  }
  wakeSupplierRetries(ai: Harness, fixedModels = false) {
    this.db.prepare(`UPDATE native_attempts SET due=0,data=json_set(data,'$.dueAt',0)
      WHERE id IN (SELECT q.id FROM queue q JOIN sessions s ON s.key=q.session
        WHERE s.ai=? AND q.state='pending'
        AND (q.supplier=? OR (? AND json_extract(native_attempts.data,'$.modelBlocked')='model')))
      AND json_extract(data,'$.modelBlocked') IN ('model','quota')`).run(ai, combinationSupplier, Number(fixedModels))
  }
  recoverCombinationQuota(ai: Harness, supplier: string | null, observedAt: number) {
    this.db.prepare('DELETE FROM combination_exhausted WHERE ai=? AND supplier=? AND observed<?')
      .run(ai, supplier ?? '', observedAt)
  }
  deferNativeAttempt(id: string, attempt: NativeAttempt, error: string,
    exhausted?: { ai: Harness; supplier: string | null; due: number; observed: number }, claudeApiError = false) {
    this.atomic(() => {
      if (exhausted) this.db.prepare(`INSERT INTO combination_exhausted (ai,supplier,due,observed) VALUES (?,?,?,?)
        ON CONFLICT(ai,supplier) DO UPDATE SET due=MAX(due,excluded.due),observed=MAX(COALESCE(observed,0),excluded.observed)`)
        .run(exhausted.ai, exhausted.supplier ?? '', exhausted.due, exhausted.observed)
      this.saveNativeAttempt(id, attempt)
      if (claudeApiError) this.db.prepare(`INSERT OR IGNORE INTO session_run_failures (session)
        SELECT session FROM queue WHERE id=? AND state='running'`).run(id)
      this.db.prepare(`UPDATE queue SET state='pending',error=? WHERE id=? AND state='running'`).run(error, id)
    })
  }
  blockNativeAttempt(id: string, attempt: NativeAttempt, error: string) {
    this.atomic(() => {
      // 登录失效是供应级问题，保留可由用户切换供应后恢复的标记。
      this.saveNativeAttempt(id, { ...attempt, dueAt: 0, modelBlocked: 'login' })
      this.db.prepare(`UPDATE queue SET state='failed',error=? WHERE id=? AND state='running'`).run(error, id)
    })
  }
  pinQueuedModel(id: string, model: string | null) {
    this.db.prepare(`INSERT INTO queue_models (item,model) VALUES (?,?)
      ON CONFLICT(item) DO UPDATE SET model=excluded.model WHERE queue_models.model IS NULL AND excluded.model IS NOT NULL`).run(id, model)
  }
  queuedSupplier(target: SessionRef, id: string, viewer?: Viewer): string | undefined {
    const key = this.queueSession(target, viewer)
    const item = this.db.prepare('SELECT supplier FROM queue WHERE session=? AND id=?').get(key, id)
    if (!item) throw new ServiceError(404, '排队消息不存在')
    return typeof item.supplier === 'string' ? item.supplier : undefined
  }
  changeBlockedModel(target: SessionRef, id: string, model: string | null | undefined, viewer?: Viewer, resetEffort = false, supplier?: string | null) {
    this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      const item = this.db.prepare(`SELECT q.supplier,q.state,q.error,qm.model,qm.effort FROM queue q LEFT JOIN queue_models qm ON qm.item=q.id
        WHERE q.session=? AND q.id=? AND q.state IN ('pending','failed')`).get(row.key, id) as
        { supplier: string | null; state: string; error: string; model: string | null; effort: string | null } | undefined
      const attempt = this.nativeAttempt(id)
      // 旧数据可能只有失败错误文本而没有 login 标记，仍按登录失效恢复。
      const loginBlocked = attempt?.modelBlocked === 'login' ||
        !!item && item.state === 'failed' && item.error === codexLoginExpired
      const recoverable = !!item && !!attempt && !attempt.final &&
        (item.state === 'pending' && (attempt.modelBlocked === 'model' || attempt.modelBlocked === 'quota') ||
          item.state === 'failed' && loginBlocked)
      if (!this.runtimeAvailable(target) || !recoverable) throw new ServiceError(409, '只能修改因模型、额度或登录失效等待的消息')
      const nextModel = model === undefined ? item.model : model
      if ((supplier === undefined ? item.supplier : supplier) === combinationSupplier && !nextModel) {
        throw new ServiceError(422, '组合供应没有默认模型，请明确选择模型')
      }
      const switched = supplier !== undefined && supplier !== item.supplier
      if (switched && attempt.hostedCheckpoint) throw new ServiceError(409, '已送达的旧版请求须使用已核实的原供应')
      const nextEffort = resetEffort || switched ? null : item.effort
      if (!switched && item.model === nextModel && item.effort === nextEffort) throw new ServiceError(409, '请选择其他模型或思考强度')
      this.db.prepare(`INSERT INTO queue_models (item,model,effort,effort_override) VALUES (?,?,?,?)
        ON CONFLICT(item) DO UPDATE SET model=excluded.model,effort=excluded.effort,
        effort_override=MAX(queue_models.effort_override,excluded.effort_override)`).run(id, nextModel, nextEffort, Number(resetEffort || switched))
      const next = switched
        ? { ...initialAttempt(), phase: 'supplier' as const, generation: attempt.generation + 1,
          context: this.handoffContext(target, id, attempt.progress ?? ''),
          ...(attempt.toolApprovals === undefined ? {} : { toolApprovals: attempt.toolApprovals }) }
        : { ...attempt, retries: 0, modelBlocked: undefined }
      if (item.state === 'failed' && loginBlocked) {
        this.recoverLoginSession(row.key, item.supplier ?? null,
          supplier === undefined ? item.supplier : supplier, nextModel, nextEffort)
      }
      this.saveNativeAttempt(id, { ...next, dueAt: Date.now() })
      this.db.prepare("UPDATE queue SET error='',state=CASE WHEN state='failed' THEN 'pending' ELSE state END,supplier=? WHERE id=?")
        .run(supplier === undefined ? item.supplier : supplier, id)
    })
  }
  // 供应登录失效会影响整个会话。恢复时同步默认运行设置，并把尚未投递、
  // 仍指向同一失效供应的后续消息一起迁移，避免下一条消息继续撞同一个错误。
  private recoverLoginSession(session: string, previousSupplier: string | null, supplier: string | null,
    model: string | null, effort: string | null) {
    this.saveSessionSupplier(session, supplier)
    this.saveModel('session', session, model)
    this.saveEffort('session', session, effort)
    const pending = this.db.prepare(`SELECT q.id FROM queue q LEFT JOIN native_attempts a ON a.id=q.id
      WHERE q.session=? AND q.state='pending' AND q.goal=0 AND q.supplier IS ?
      AND a.id IS NULL AND NOT EXISTS(SELECT 1 FROM messages WHERE id=q.id)
      AND NOT EXISTS(SELECT 1 FROM queue_controls c WHERE c.item=q.id)
      AND NOT EXISTS(SELECT 1 FROM peer_task_turns t WHERE t.id=q.id)`).all(session, previousSupplier) as { id: string }[]
    const update = this.db.prepare('UPDATE queue SET supplier=? WHERE id=?')
    const pin = this.db.prepare(`INSERT INTO queue_models (item,model,effort,effort_override) VALUES (?,?,?,1)
      ON CONFLICT(item) DO UPDATE SET model=excluded.model,effort=excluded.effort,effort_override=1`)
    for (const item of pending) {
      update.run(supplier, item.id)
      pin.run(item.id, model, effort)
    }
  }
  setQueuePaused(target: SessionRef, paused: boolean, viewer?: Viewer) {
    return this.atomic(() => {
      const session = this.queueSession(target, viewer)
      if (paused) this.db.prepare('INSERT OR IGNORE INTO queue_pauses VALUES (?)').run(session)
      else this.db.prepare('DELETE FROM queue_pauses WHERE session=?').run(session)
    })
  }
  private queueSession(target: SessionRef, viewer?: Viewer) {
    const session = this.required(target)
    this.requireFolderRole(session.folder, 'edit', viewer)
    if (!this.runtimeAvailable(target)) throw new ServiceError(409, '此会话的队列不可操作')
    this.requireRenewalIdle(session.key)
    return session.key
  }
  private editableQueued(session: string, id: string) {
    const item = this.db.prepare(`SELECT q.*,p.token,p.editor,p.lease_until,p.not_before,COALESCE(p.position,q.seq) AS position,
      c.kind,c.resume_at,c.model AS control_model,c.effort AS control_effort,c.reset_model AS control_model_reset,c.runtime AS control_runtime
      FROM queue q LEFT JOIN queue_policy p ON p.item=q.id
      LEFT JOIN queue_controls c ON c.item=q.id WHERE q.session=? AND q.id=? AND q.state='pending' AND q.goal=0
      AND NOT EXISTS(SELECT 1 FROM messages WHERE id=q.id)
      AND NOT EXISTS(SELECT 1 FROM queue_interrupt_guides WHERE item=q.id)
      AND NOT EXISTS(SELECT 1 FROM peer_task_turns WHERE id=q.id)`).get(session, id)
    if (!item) throw new ServiceError(409, '排队消息已开始投递或发生变化')
    return item
  }
  private persistQueueControl(id: string, control: QueueControl) {
    this.db.prepare(`INSERT INTO queue_controls (item,kind,resume_at,model,effort,reset_model,runtime) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(item) DO UPDATE SET resume_at=excluded.resume_at,model=excluded.model,
      effort=excluded.effort,reset_model=excluded.reset_model,runtime=excluded.runtime`).run(id, control.kind,
      control.kind === 'pause' ? control.resumeAt : null, control.kind === 'model' ? control.model ?? '' : null,
      control.kind === 'model' && control.effort !== undefined ? control.effort ?? '' : null,
      Number(control.kind === 'model' && control.model === null),
      control.kind === 'model' && control.runtime ? JSON.stringify(control.runtime) : null)
  }
  private recordControlSettlement(session: string, id: string, now: number, removed = false) {
    const row = this.db.prepare(`SELECT q.id,q.created,c.kind,c.resume_at,c.model AS control_model,
      c.effort AS control_effort,c.reset_model,c.runtime AS control_runtime
      FROM queue_controls c JOIN queue q ON q.id=c.item WHERE q.id=? AND q.session=?`).get(id, session)
    if (!row) return
    this.db.prepare(`INSERT INTO queue_control_history (item,settled) VALUES (?,?)
      ON CONFLICT(item) DO UPDATE SET settled=excluded.settled`).run(id,
      JSON.stringify({ ...row, settledAt: now, ...(removed ? { removed: true } : {}) }))
  }
  addQueueControl(target: SessionRef, id: string, requested: NewQueueControl,
    placement?: QueuePlacement, viewer?: Viewer, validateCurrent?: (control: QueueControl, supplier?: string) => void,
    resolveCwd?: (value: string) => string | undefined) {
    return this.atomic(() => {
      const session = this.queueSession(target, viewer)
      this.preventLegacyReplay(id, viewer)
      const current = requested.kind === currentModelControl
      const requestedCwd = current ? requested.cwd : undefined
      const intent = current ? [currentModelControl, ...(requestedCwd === undefined ? [] : [requestedCwd])] : []
      const submission = (control: unknown) => JSON.stringify(['queue-control', control, placement, ...intent])
      const receipt = this.db.prepare(`SELECT r.session,r.fingerprint,h.submitted FROM receipts r
        LEFT JOIN queue_control_history h ON h.item=r.id WHERE r.id=?`).get(id)
      const fingerprint = (submission: string) => createHash('sha256').update(submission).digest('hex')
      if (receipt) {
        let submitted = submission(requested)
        if (current && typeof receipt.submitted === 'string') {
          // Reuse the original resolved settings even if the session changed or the row was consumed.
          const fields = JSON.parse(receipt.submitted)
          submitted = submission(fields[1])
        }
        if (receipt.session !== session || receipt.fingerprint !== fingerprint(submitted)) {
          throw new ServiceError(409, '队列项编号已用于另一项提交')
        }
        return { id }
      }
      if (placement) this.editableQueued(session, placement.anchor)
      let cwd: string | undefined
      if (requestedCwd !== undefined) {
        if (!this.nativeTakeover || target.ai !== 'codex') throw new ServiceError(409, '已有会话的工作目录固定')
        cwd = resolveCwd?.(requestedCwd)
        if (!cwd) throw new ServiceError(422, '请选择可用的工作目录')
      }
      const supplier = this.supplier(session)
      const control: QueueControl = current ? {
        kind: 'model', model: this.model('session', session) ?? null, effort: this.effort('session', session) ?? null,
        ...(this.nativeTakeover ? { runtime: { captured: true, supplier: supplier ?? null,
          cwd: cwd ?? this.required(target).cwd ?? null, permissionMode: this.legacyPermissionForKey(session) ?? null } } : {}),
      } : requested
      if (current) validateCurrent?.(control, supplier)
      const submitted = submission(control)
      this.db.prepare("INSERT INTO queue (id,session,text,attachments,state,created,supplier) VALUES (?,?,'','[]','pending',?,?)")
        .run(id, session, Date.now(), control.kind === 'model' ? supplier ?? null : null)
      this.persistQueueControl(id, control)
      if (placement) {
        const rows = this.db.prepare(`SELECT q.id,COALESCE(p.position,q.seq) AS position FROM queue q
          LEFT JOIN queue_policy p ON p.item=q.id WHERE q.session=? ORDER BY position,q.seq`).all(session)
        const order = rows.filter(row => row.id !== id).map(row => String(row.id))
        order.splice(order.indexOf(placement.anchor) + Number(placement.side === 'after'), 0, id)
        this.saveQueueOrder(order, rows.map(row => Number(row.position)))
      }
      this.db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(id, session, fingerprint(submitted))
      this.db.prepare('INSERT INTO queue_control_history (item,submitted) VALUES (?,?)').run(id, submitted)
      return { id }
    })
  }
  setQueuedWeight(target: SessionRef, id: string, weight: number, viewer?: Viewer) {
    if (!Number.isSafeInteger(weight) || weight < -999 || weight > 999) {
      throw new ServiceError(400, '队列权重需为 -999 到 999 的整数')
    }
    this.atomic(() => {
      const session = this.queueSession(target, viewer)
      this.editableQueued(session, id)
      this.db.prepare('UPDATE queue SET weight=? WHERE id=? AND session=?').run(weight, id, session)
    })
  }
  orderQueued(target: SessionRef, ids: string[], viewer?: Viewer, now = Date.now()) {
    this.atomic(() => {
      const session = this.queueSession(target, viewer)
      if (new Set(ids).size !== ids.length) throw new ServiceError(400, '队列顺序无效')
      const positions = ids.map(id => {
        const item = this.editableQueued(session, id)
        if (Number(item.lease_until) > now) throw new ServiceError(409, '不能移动正在编辑的消息')
        return Number(item.position)
      }).sort((left, right) => left - right)
      this.saveQueueOrder(ids, positions)
    })
  }
  captureQueuePlan(target: SessionRef, viewer?: Viewer, now = Date.now()) {
    const key = this.queueSession(target, viewer)
    const { cwd, model, effort, supplier } = this.entry(this.required(target), viewer)
    return { rows: this.planSlots(key, now), cwd, model, effort, supplier }
  }
  queuePlanHistory(target: SessionRef, viewer?: Viewer) {
    const key = this.queueSession(target, viewer)
    const rows = this.db.prepare(`SELECT role,substr(text,1,700) AS text FROM messages
      WHERE session=? AND role IN ('user','assistant') AND text<>'' ORDER BY seq DESC LIMIT 8`).all(key)
    return rows.reverse().map(row => ({
      role: row.role === 'assistant' ? 'assistant' as const : 'user' as const,
      text: String(row.text),
    }))
  }
  setAutoQueuePlan(target: SessionRef, enabled: boolean, viewer?: Viewer) {
    this.atomic(() => {
      const key = this.queueSession(target, viewer)
      if (enabled) this.db.prepare('INSERT OR IGNORE INTO queue_autoplan(session,generation) VALUES (?,?)').run(key, randomUUID())
      else this.db.prepare('DELETE FROM queue_autoplan WHERE session=?').run(key)
    })
  }
  legacyAutoQueuePlan(target: SessionRef): MigratedAutoPlan | undefined {
    if (!this.hasAutoQueuePlanSettings) return
    const stored = this.db.prepare('SELECT settings FROM queue_autoplan WHERE session=?').get(keyOf(target))?.settings
    return typeof stored === 'string' ? JSON.parse(stored) as MigratedAutoPlan : undefined
  }
  autoQueuePlans(now = Date.now()) {
    const heads = this.db.prepare(`SELECT q.id AS head,s.ai,s.id AS id,auto.generation,auto.settled ${this.queueHeads}
      AND auto.generation IS NOT NULL AND c.item IS NULL AND p.not_before IS NULL AND q.goal=0 AND ${this.queueDue}<=$now
      AND NOT ${this.renewedSessionOpening} AND NOT EXISTS (SELECT 1 FROM messages WHERE id=q.id) ORDER BY q.seq`).all({ now })
    return heads.flatMap(head => {
      const target = { ai: head.ai as Harness, id: String(head.id) }
      const current = this.autoPlanSnapshot(target, String(head.head), now)
      return current && current.signature !== head.settled ? [{ target, generation: String(head.generation), ...current }] : []
    })
  }
  settleAutoQueuePlan(target: SessionRef, generation: string, signature: string, head: string, order?: readonly string[], now = Date.now()) {
    return this.settleAutoQueueBatch(target, generation, signature, head, order, [], now)?.moved
  }
  settleAutoQueueBatch(target: SessionRef, generation: string, signature: string, head: string, order?: readonly string[],
    parallel: readonly QueuePlanGroup[] = [], now = Date.now()) {
    return this.atomic(() => {
      const key = keyOf(target)
      if (this.renewalPending(key)) return
      const current = this.db.prepare(`SELECT auto.generation FROM queue_autoplan auto JOIN sessions s ON s.key=auto.session
        WHERE auto.session=? AND ${this.runtimeAvailableSql} AND NOT EXISTS(SELECT 1 FROM queue_pauses WHERE session=?)`).get(key, key)
      if (current?.generation !== generation) return
      const before = this.autoPlanSnapshot(target, head, now)
      if (!before || before.signature !== signature) return
      const applied = order ? this.applyQueueBatchSlots(target, before.rows, order, parallel, now) : { moved: 0, branches: [] }
      const ranked = new Set(before.rows.map(row => row.id))
      const after = this.planSlots(key, now).filter(row => ranked.has(row.id))
      this.db.prepare('UPDATE queue_autoplan SET settled=? WHERE session=?').run(this.planSignature(after), key)
      return applied
    })
  }
  private planSignature(rows: readonly QueuePlanRow[]) {
    return createHash('sha256').update(JSON.stringify(rows.map(row => [row.id, row.revision]))).digest('hex')
  }
  private autoPlanSnapshot(target: SessionRef, head: string, now: number) {
    try {
      const { rows, ...settings } = this.captureQueuePlan(target, undefined, now)
      if (rows[0]?.id !== head) return
      const batch = rows.filter(row => row.segment === rows[0]?.segment)
      if (batch.length < queueAutomaticPlanMinimum) return
      const planner = this.legacyAutoQueuePlan(target)
      const inherit = !planner?.ai || planner.ai === target.ai
      return { rows: batch, signature: this.planSignature(batch), head, settings: planner ? {
        cwd: settings.cwd, ai: planner.ai, model: planner.model ?? (inherit ? settings.model : undefined),
        effort: planner.effort ?? (inherit ? settings.effort : undefined),
        supplier: planner.supplier === null ? undefined : planner.supplier ?? (inherit ? settings.supplier : undefined),
      } : settings }
    } catch (error) {
      if (!(error instanceof ServiceError && error.status === 409)) throw error
    }
  }
  applyQueuePlan(target: SessionRef, original: readonly QueuePlanRow[], order: readonly string[], viewer?: Viewer, now = Date.now()) {
    return this.atomic(() => this.reorderPlanSlots(this.planSlots(this.queueSession(target, viewer), now), original, order))
  }
  applyQueueBatch(target: SessionRef, original: readonly QueuePlanRow[], order: readonly string[],
    parallel: readonly QueuePlanGroup[], viewer?: Viewer, now = Date.now()) {
    return this.atomic(() => {
      this.queueSession(target, viewer)
      return this.applyQueueBatchSlots(target, original, order, parallel, now)
    })
  }
  private applyQueueBatchSlots(target: SessionRef, original: readonly QueuePlanRow[], order: readonly string[],
    parallel: readonly QueuePlanGroup[], now: number) {
    const source = this.required(target)
    const current = this.planSlots(source.key, now)
    const slots = new Map(current.map(row => [row.id, row]))
    const snapshot = new Map(original.map(row => [row.id, row]))
    const transferred = new Set<string>()
    const branches: QueuePlanBranch[] = []
    const paused = !!this.db.prepare('SELECT 1 FROM queue_pauses WHERE session=?').get(source.key)
    for (const group of parallel) {
      const first = slots.get(group.ids[0]!)
      if (!first || !group.task.trim() || group.task.length > queuePlanTaskLimit || new Set(group.ids).size !== group.ids.length ||
        !group.ids.every(id => {
          const before = snapshot.get(id), after = slots.get(id)
          return !transferred.has(id) && before?.branchable && after?.branchable &&
            before.revision === after.revision && after.segment === first.segment && after.delivery === first.delivery
        })) continue
      const batch = this.prepareQueueBranch(source.ai, source.key, group.ids)
      if (!batch) continue
      const child = { ai: source.ai, id: randomUUID() }
      const childKey = keyOf(child)
      this.db.prepare('INSERT INTO sessions (key,ai,id,folder,name,parent,updated,archived) VALUES (?,?,?,?,?,?,?,0)')
        .run(childKey, child.ai, child.id, source.folder, group.task.slice(0, 60), source.key, now)
      this.saveLegacyPermission(child, this.hostedLegacyPermission(target))
      if (source.cwd) this.pinWorkingDirectory(child, source.cwd)
      if (first.supplier) this.saveSessionSupplier(childKey, first.supplier)
      const sameSupplier = this.supplier(source.key) === (first.supplier ?? undefined)
      const model = sameSupplier ? this.model('session', source.key) : undefined
      const effort = sameSupplier ? this.effort('session', source.key) : undefined
      if (model) this.saveModel('session', childKey, model)
      if (effort) this.saveEffort('session', childKey, effort)
      if (paused) this.db.prepare('INSERT INTO queue_pauses VALUES (?)').run(childKey)
      const primary = first.id
      const task = group.task.trim()
      // The current queue and receipt owners move to the child. Capture the inputs before that move.
      this.db.prepare('INSERT INTO queue_plan_transfers VALUES (?,?,?,?,?,?,?)')
        .run(childKey, source.key, primary, source.folder, task, now, JSON.stringify(batch.inputs))
      this.db.prepare('UPDATE queue SET session=?,text=?,attachments=? WHERE id=?')
        .run(childKey, task, JSON.stringify(batch.attachments), primary)
      for (const original of batch.sources) {
        this.db.prepare('UPDATE receipts SET session=? WHERE id=? AND session=?').run(childKey, original.id, source.key)
      }
      for (const attachment of batch.attachments) {
        this.db.prepare('UPDATE attachment_owners SET session=? WHERE attachment=? AND session=?')
          .run(childKey, attachment.id, source.key)
      }
      for (const id of group.ids) {
        this.comments.moveQueued(id, source.key, childKey, primary)
        if (id !== primary) {
          this.db.prepare('DELETE FROM queue_plan_sources WHERE item=?').run(id)
          this.db.prepare('DELETE FROM queue WHERE id=?').run(id)
        }
        transferred.add(id)
      }
      this.db.prepare(`INSERT INTO queue_plan_sources VALUES (?,?)
        ON CONFLICT(item) DO UPDATE SET sources=excluded.sources`).run(primary, JSON.stringify(batch.sources))
      branches.push({ ...group, session: child })
    }
    const moved = this.reorderPlanSlots(current.filter(row => !transferred.has(row.id)), original, order)
    return { moved, branches }
  }
  private prepareQueueBranch(ai: Harness, session: string, ids: readonly string[]) {
    const read = this.db.prepare(`SELECT q.text,q.attachments,q.created,r.fingerprint,ps.sources,t.destination AS prior
      FROM queue q JOIN receipts r ON r.id=q.id AND r.session=q.session
      LEFT JOIN queue_plan_sources ps ON ps.item=q.id
      LEFT JOIN queue_plan_transfers t ON t.destination=q.session AND t.primary_item=q.id
      WHERE q.id=? AND q.session=?`)
    const attachments: Attachment[] = []
    const sources: QueuePlanSource[] = []
    const inputs = []
    for (const id of ids) {
      const item = read.get(id, session)
      if (!item) return
      const files = JSON.parse(String(item.attachments)) as Attachment[]
      // A split from an earlier schema can carry its display sources without a provable parent transfer.
      inputs.push({ id, text: String(item.text), attachments: files, createdAt: Number(item.created),
        fingerprint: String(item.fingerprint), ...(item.prior ? { prior: String(item.prior) } :
          typeof item.sources === 'string' ? { unsealed: true } : {}) })
      attachments.push(...files)
      if (typeof item.sources === 'string') {
        sources.push(...JSON.parse(item.sources) as QueuePlanSource[])
      } else {
        sources.push({ id, text: String(item.text), ...(files.length ? { files: files.map(file => file.name) } : {}) })
      }
      if (sources.length > 100 || attachments.length > 10) return
    }
    try {
      nativeAttachmentSizes(attachments)
    } catch { return }
    const files = attachments.map(ref => this.attachment(ref.id))
    if (!files.every(file => file !== undefined)) return
    try { nativeAttachments(ai, files) } catch { return }
    const digests = new Map(attachments.map((ref, index) =>
      [ref.id, createHash('sha256').update(files[index]!.bytes).digest('hex')]))
    return { attachments, sources, inputs: inputs.map(input => ({ ...input,
      attachments: input.attachments.map(ref => ({ ...ref, sha256: digests.get(ref.id)! })),
    })) }
  }
  private reorderPlanSlots(rows: ReturnType<Repository['planSlots']>, original: readonly QueuePlanRow[], order: readonly string[]) {
      const snapshot = new Map(original.map(item => [item.id, item]))
      const rank = new Map(order.map((id, index) => [id, index]))
      let group: typeof rows = []
      let moved = 0
      const flush = () => {
        if (group.length > 1) {
          const arranged = [...group].sort((left, right) => rank.get(left.id)! - rank.get(right.id)!)
          moved += arranged.filter((item, index) => item.id !== group[index]!.id).length
          this.saveQueueOrder(arranged.map(item => item.id), group.map(item => item.position))
        }
        group = []
      }
      let previous: typeof rows[number] | undefined
      for (const row of rows) {
        const before = snapshot.get(row.id)
        if (!before || before.revision !== row.revision || !rank.has(row.id)) {
          flush(); previous = undefined; continue
        }
        if (previous && (previous.segment !== row.segment || snapshot.get(previous.id)?.segment !== before.segment)) flush()
        group.push(row)
        previous = row
      }
      flush()
      return moved
  }
  private planSlots(session: string, now: number): (QueuePlanRow & { position: number; delivery: string; supplier: string | null })[] {
    const rows = this.db.prepare(`SELECT q.id,q.text,q.attachments,q.state,q.supplier,q.sandbox,q.approval_actor,q.codex_plan,q.runner_default_permission,
      COALESCE(p.position,q.seq) AS position,p.not_before,p.lease_until,c.item AS control,qm.model,qm.effort,
      qm.item IS NOT NULL AS modelPinned,qm.effort_override,
      EXISTS(SELECT 1 FROM messages WHERE id=q.id) AS sent,g.item AS guide,t.id AS peer FROM queue q
      LEFT JOIN queue_policy p ON p.item=q.id LEFT JOIN queue_controls c ON c.item=q.id
      LEFT JOIN queue_interrupt_guides g ON g.item=q.id
      LEFT JOIN peer_task_turns t ON t.id=q.id
      LEFT JOIN queue_models qm ON qm.item=q.id WHERE q.session=? AND q.goal=0
      AND NOT EXISTS(SELECT 1 FROM session_trigger_messages WHERE item=q.id)
      ORDER BY ${this.hasQueueWeight ? 'q.weight DESC,' : ''}position,q.seq LIMIT 101`).all(session)
    if (rows.length > 100) throw new ServiceError(409, '发件箱计划最多分析 100 个队列项')
    const defaultPermission = (this.nativeTakeover ? this.legacyPermissionForKey(session) : undefined) ?? 'read-only'
    const sourceLimit = Math.min(queuePlanTaskLimit, Math.floor(72_000 / Math.max(1, rows.length)))
    let segment = 0
    let branchable = true
    return rows.flatMap(row => {
      if (row.state !== 'pending' || row.control || row.sent || row.guide || row.peer || row.approval_actor || row.not_before !== null || Number(row.lease_until) > now) {
        segment++
        if (row.state !== 'running') branchable = false
        return []
      }
      const { id, text, position, supplier } = row as { id: string; text: string; position: number; supplier: string | null }
      const permission = row.runner_default_permission ? ['runner-default'] : row.sandbox ?? defaultPermission
      const delivery = JSON.stringify([supplier, row.modelPinned, row.model, row.effort, row.effort_override, permission, row.codex_plan])
      const revision = createHash('sha256').update(JSON.stringify([position, text, row.attachments, delivery])).digest('hex')
      const files = (JSON.parse(String(row.attachments)) as Attachment[]).map(file => file.name.slice(0, 100))
      return [{ id, text: text.slice(0, sourceLimit), files, revision, segment, position, delivery, supplier,
        branchable: branchable && text.length <= sourceLimit }]
    })
  }
  private saveQueueOrder(ids: string[], positions: number[]) {
    const save = this.db.prepare(`INSERT INTO queue_policy (item,position) VALUES (?,?)
      ON CONFLICT(item) DO UPDATE SET position=excluded.position WHERE position IS NOT excluded.position`)
    ids.forEach((id, index) => save.run(id, positions[index]!))
  }
  beginQueueEdit(target: SessionRef, id: string, viewer?: Viewer, now = Date.now(), resume?: string) {
    return this.atomic(() => {
      const item = this.editableQueued(this.queueSession(target, viewer), id)
      const control = controlOf(item as unknown as QueuedRow)
      if (control?.kind === 'model' && control.runtime && !control.runtime.captured) {
        throw new ServiceError(409, '接管的运行设置控制项只能移动或移除')
      }
      if (item.approval_actor && item.approval_actor !== viewer?.id) throw new ServiceError(403, '仅审批发起账号可编辑此消息')
      const sameEditor = resume && item.token === resume && item.editor === (viewer?.id ?? '')
      if (!sameEditor && Number(item.lease_until) > now) throw new ServiceError(409, '这条消息正在其他窗口编辑')
      const token = randomUUID()
      const expiresAt = now + queueEditLeaseMs
      this.db.prepare(`INSERT INTO queue_policy (item,token,editor,lease_until) VALUES (?,?,?,?)
        ON CONFLICT(item) DO UPDATE SET token=excluded.token,editor=excluded.editor,lease_until=excluded.lease_until`)
        .run(id, token, viewer?.id ?? '', expiresAt)
      return { token, expiresAt, text: String(item.text), attachments: JSON.parse(String(item.attachments)) as Attachment[],
        notBefore: typeof item.not_before === 'number' ? item.not_before : null, control, revision: queueEditRevision(item) }
    })
  }
  saveQueueControl(target: SessionRef, id: string, token: string, control: QueueControl, viewer?: Viewer,
    now = Date.now(), supplier?: string | null) {
    this.atomic(() => {
      const row = this.requireQueueEdit(this.queueSession(target, viewer), id, token, now, viewer)
      if (row.kind !== control.kind) throw new ServiceError(409, '队列控制项类型已变化')
      const previous = controlOf(row as unknown as QueuedRow)
      const runtime = previous?.kind === 'model' ? previous.runtime : undefined
      if (runtime && !runtime.captured || supplier !== undefined && !runtime?.captured) {
        throw new ServiceError(409, '此队列控制项不能修改运行供应')
      }
      if (control.kind === 'model' && runtime?.captured) {
        if (supplier !== undefined) this.db.prepare('UPDATE queue SET supplier=? WHERE id=?').run(supplier, id)
        this.persistQueueControl(id, { ...control, runtime: { ...runtime, supplier: supplier === undefined ? runtime.supplier : supplier } })
      } else this.persistQueueControl(id, control)
      this.db.prepare('UPDATE queue_policy SET token=NULL,editor=NULL,lease_until=NULL WHERE item=?').run(id)
    })
  }
  private requireQueueEdit(session: string, id: string, token: string, now: number, viewer?: Viewer, revision?: string) {
    const item = this.editableQueued(session, id)
    if (item.approval_actor && item.approval_actor !== viewer?.id) throw new ServiceError(403, '仅审批发起账号可编辑此消息')
    if (item.token !== token || item.editor !== (viewer?.id ?? '') || (!revision && Number(item.lease_until) <= now)) {
      throw new ServiceError(409, '编辑保护已失效，请重新打开')
    }
    if (revision && queueEditRevision(item) !== revision) throw new ServiceError(409, '原排队消息已变化，请核对本机改稿')
    return item
  }
  renewQueueEdit(target: SessionRef, id: string, token: string, viewer?: Viewer, now = Date.now()) {
    return this.atomic(() => {
      this.requireQueueEdit(this.queueSession(target, viewer), id, token, now, viewer)
      const expiresAt = now + queueEditLeaseMs
      this.db.prepare('UPDATE queue_policy SET lease_until=? WHERE item=?').run(expiresAt, id)
      return { expiresAt }
    })
  }
  cancelQueueEdit(target: SessionRef, id: string, token: string, viewer?: Viewer) {
    const session = this.queueSession(target, viewer)
    this.db.prepare(`UPDATE queue_policy SET token=NULL,editor=NULL,lease_until=NULL WHERE item=? AND token=? AND editor=?
      AND EXISTS(SELECT 1 FROM queue WHERE id=? AND session=?)`).run(id, token, viewer?.id ?? '', id, session)
  }
  saveQueueEdit(target: SessionRef, id: string, token: string, edit: QueueEdit, viewer?: Viewer,
    validate?: (files: IncomingFile[]) => void, now = Date.now()) {
    const text = edit.text.trim()
    const fingerprint = createHash('sha256').update(JSON.stringify([text, edit.retain, { notBefore: edit.notBefore, revision: edit.revision },
      edit.files.map(file => [file.name, file.type, createHash('sha256').update(file.bytes).digest('hex')])])).digest('hex')
    this.atomic(() => {
      const actor = viewer?.id ?? ''
      const saved = this.db.prepare('SELECT session,item,actor,fingerprint FROM queue_edit_receipts WHERE token=?').get(token)
      if (saved) {
        const session = this.required(target)
        this.requireFolderRole(session.folder, 'edit', viewer)
        if (saved.session !== session.key || saved.item !== id || saved.actor !== actor || saved.fingerprint !== fingerprint) {
          throw new ServiceError(409, '此编辑编号已用于另一份改动')
        }
        return
      }
      const session = this.queueSession(target, viewer)
      // A journal may retry after its lease expires only while it still owns the same
      // pending row and the original text, attachment IDs and schedule are unchanged.
      const row = this.requireQueueEdit(session, id, token, now, viewer, edit.revision)
      if (row.kind) throw new ServiceError(409, '请通过控制项接口保存')
      const attachments = JSON.parse(String(row.attachments)) as Attachment[]
      const retained = attachments.filter(file => edit.retain.includes(file.id))
      if (retained.length !== edit.retain.length) throw new ServiceError(400, '保留的附件无效')
      if (!text && !retained.length && !edit.files.length) throw new ServiceError(400, '消息不能为空')
      validate?.([...retained.map(file => {
        const stored = this.attachment(file.id)
        if (!stored) throw new ServiceError(409, '附件已丢失')
        return stored
      }), ...edit.files])
      const nextFiles = [...retained, ...edit.files.map(file => this.addAttachment(session, file))]
      const dropOwner = this.db.prepare('DELETE FROM attachment_owners WHERE attachment=? AND session=?')
      const dropFile = this.db.prepare('DELETE FROM attachments WHERE id=?')
      for (const file of attachments) if (!edit.retain.includes(file.id) && dropOwner.run(file.id, session).changes) dropFile.run(file.id)
      this.db.prepare("UPDATE queue SET text=?,attachments=?,error='' WHERE id=?").run(text, JSON.stringify(nextFiles), id)
      const notBefore = edit.notBefore === undefined ? row.not_before ?? null : edit.notBefore
      this.db.prepare('UPDATE queue_policy SET token=NULL,editor=NULL,lease_until=NULL,not_before=? WHERE item=?').run(notBefore, id)
      this.db.prepare('INSERT INTO queue_edit_receipts VALUES (?,?,?,?,?)').run(token, session, id, actor, fingerprint)
    })
  }
  /** 分支只带走到所选消息之前的内容，第一条消息发送后新会话就开始独立运行。 */
  private branchHandoff(parent: SessionRef, messageId: string): { prompt: string; file: IncomingFile } {
    const source = this.required(parent)
    const anchor = this.db.prepare('SELECT seq,role,created FROM messages WHERE id=? AND session=?')
      .get(messageId, source.key) as { seq: number; role: HandoffMessage['role']; created: number } | undefined
    if (!anchor) throw new ServiceError(409, '分支起点消息已不存在')
    const rows = this.db.prepare(`SELECT role,text FROM messages WHERE session=? AND seq<? AND role IN ('user','assistant')
      ORDER BY seq`).all(source.key, anchor.seq) as unknown as HandoffMessage[]
    const ordinal = Number(this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session=? AND seq<=?')
      .get(source.key, anchor.seq)?.n ?? 0)
    return sessionBranchHandoff({ ai: source.ai, id: source.id, name: source.name, cwd: source.cwd,
      nativeId: this.nativeThread(parent)?.nativeId }, rows, { id: messageId, role: anchor.role, at: anchor.created, ordinal })
  }

  handoffContext(target: SessionRef, id: string, partial: string) {
    const excludeGuides = this.hasSteeredMessages
    const rows = this.db.prepare(`SELECT role,substr(text,1,1200) AS text FROM messages
      WHERE session=? AND id<>? ${excludeGuides ? 'AND NOT EXISTS(SELECT 1 FROM queue_steered_messages s WHERE s.turn=? AND s.message=messages.id)' : ''}
      ORDER BY seq DESC LIMIT 6`).all(keyOf(target), id, ...(excludeGuides ? [id] : []))
    return [...rows.reverse().map(row => `${row.role}: ${row.text}`), partial ? `中断前的输出：${partial.slice(-2400)}` : '']
      .filter(Boolean).join('\n\n')
  }
  handoffGuidance(target: SessionRef, turn: string) {
    const rows = this.db.prepare(`SELECT m.session,m.text,m.attachments FROM queue_steered_messages g
      JOIN messages m ON m.id=g.message WHERE m.session=? AND g.turn=? ORDER BY m.seq`)
      .all(keyOf(target), turn) as unknown as Pick<QueuedRow, 'session' | 'text' | 'attachments'>[]
    return rows.map(row => ({ text: row.text, files: this.queuedFiles(row) }))
  }
  recordActivity(target: SessionRef, id: string, rows: ToolActivity[]) {
    this.db.prepare(`INSERT INTO message_activity (id,activity) SELECT id,? FROM queue
      WHERE id=? AND session=? AND state='running' ON CONFLICT(id) DO UPDATE SET activity=excluded.activity`)
      .run(JSON.stringify(rows), id, keyOf(target))
  }
  recordAgents(target: SessionRef, turn: string, rows: AgentActivity[]) {
    this.atomic(() => {
      const key = keyOf(target)
      if (!this.db.prepare(`SELECT 1 FROM queue WHERE id=? AND session=? AND state='running'`).get(turn, key)) return
      const save = this.db.prepare(`INSERT INTO session_agents (session,id,turn,status,task,summary,updated,label,model) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session,id) DO UPDATE SET turn=excluded.turn,status=excluded.status,task=COALESCE(excluded.task,task),
          summary=COALESCE(excluded.summary,summary),updated=excluded.updated,
          label=COALESCE(excluded.label,label),model=COALESCE(excluded.model,model)`)
      const stamp = Date.now()
      for (const row of rows) save.run(key, row.id, turn, row.status, row.task ?? null, row.summary ?? null, stamp, row.label ?? null, row.model ?? null)
      this.db.prepare(`DELETE FROM session_agents WHERE session=? AND id IN
        (SELECT id FROM session_agents WHERE session=? ORDER BY updated DESC,id LIMIT -1 OFFSET 24)`).run(key, key)
    })
  }
  private recordUserMessage(item: QueuedRow) {
    if (this.nativeTakeover && this.nativeAttempt(item.id)?.hostedCheckpoint?.user) return
    this.db.prepare(`INSERT OR IGNORE INTO messages (id,session,role,text,created,attachments) VALUES (?,?,'user',?,?,?)`)
      .run(item.id, item.session, item.text, Date.now(), item.attachments)
  }
  beginSteer(target: SessionRef, id: string, turn: string, viewer?: Viewer, interrupt = false) {
    return this.atomic(() => {
      const session = this.queueSession(target, viewer)
      const row = this.editableQueued(session, id)
      if (row.kind || (row.approval_actor && !row.native_permission) || Number(row.lease_until) > Date.now() || Number(row.not_before) > Date.now()) {
        throw new ServiceError(409, '此消息当前不能用作引导')
      }
      // 循环/触发消息入队时不携带运行设置，运行时沿用会话设置；引导也沿用当前轮次的设置，两者没有冲突。
      const compatible = this.db.prepare(`SELECT 1 FROM queue a JOIN queue b ON b.session=a.session
        LEFT JOIN queue_models am ON am.item=a.id LEFT JOIN queue_models bm ON bm.item=b.id
        WHERE a.session=? AND a.id=? AND a.state='running' AND b.id=?
        AND ((a.supplier IS b.supplier AND am.model IS bm.model AND am.effort IS bm.effort
          AND a.native_permission IS b.native_permission AND (b.native_permission IS NULL OR a.approval_actor=b.approval_actor)
          AND a.runner_default_permission=b.runner_default_permission
          AND COALESCE(a.sandbox,?)=COALESCE(b.sandbox,?) AND a.codex_plan=b.codex_plan)
          OR EXISTS(SELECT 1 FROM session_trigger_messages t WHERE t.item=b.id))`)
      const defaultPermission = this.hostedLegacyPermission(target) ?? 'read-only'
      if (!compatible.get(session, turn, id, defaultPermission, defaultPermission)) {
        throw new ServiceError(409, '引导消息须与当前轮次使用同一运行设置')
      }
      const item = row as unknown as QueuedRow
      const files = this.queuedFiles(item)
      // Persist the delivery intent before writing to the process. Restart cannot replay it automatically.
      if (interrupt) {
        const guide = this.db.prepare('SELECT 1 FROM queue_interrupt_guides WHERE session=? AND (item<>? OR interrupted IS NOT NULL)').get(session, turn)
        if (guide ||
          this.db.prepare("SELECT 1 FROM queue WHERE session=? AND state='uncertain' LIMIT 1").get(session)) {
          throw new ServiceError(409, '先核对本会话尚未确认的投递')
        }
        this.db.prepare('DELETE FROM queue_interrupt_guides WHERE session=? AND item=?').run(session, turn)
        this.db.prepare('INSERT INTO queue_interrupt_guides(session,item,interrupted) VALUES (?,?,?)').run(session, id, turn)
      }
      this.db.prepare("UPDATE queue SET state='uncertain',error=? WHERE id=?")
        .run(interrupt ? '等待原轮退出后派发引导' : '引导送达待确认', id)
      return { text: item.text, files }
    })
  }
  finishInterruptGuide(target: SessionRef, turn: string, answer: RunResult | undefined, partial: string, replyId: string = randomUUID()) {
    this.atomic(() => {
      const key = keyOf(target)
      const guide = this.db.prepare('SELECT item FROM queue_interrupt_guides WHERE session=? AND interrupted=?').get(key, turn)
      if (!guide) return
      if (answer) this.saveSuccessfulReply(key, turn, answer, replyId)
      else {
        const original = this.db.prepare(`SELECT q.supplier,m.model FROM queue q LEFT JOIN queue_models m ON m.item=q.id
          WHERE q.session=? AND q.id=?`).get(key, turn)
        const attempt = this.recoverNative ? this.nativeAttempt(turn) : undefined
        if (attempt?.nativeId) {
          const channel = original?.supplier === combinationSupplier ? attempt.channel : undefined
          if (channel !== undefined && typeof original?.model === 'string') this.saveCombinationActive(key, original.model, channel)
          const supplier = channel === undefined ? original?.supplier : channel
          this.saveNativeThread(key, attempt.nativeId, supplier == null ? null : String(supplier))
        } else this.db.prepare('UPDATE native_threads SET reported_usage=NULL WHERE session=?').run(key)
        const split = this.steerSplit(turn)
        const rest = split ? this.steeredContinuation(partial, split.consumed) : partial
        const text = [rest.trim(), '本轮已中断，继续发送引导。'].filter(Boolean).join('\n\n')
        this.db.prepare("INSERT INTO messages (id,session,role,text,created) VALUES (?,?,'assistant',?,?)")
          .run(replyId, key, text, Date.now())
        this.comments.delivered(key, turn)
        completePeerTask(this.db, turn, { error: '原轮已中断' }, Date.now())
        this.db.prepare('DELETE FROM queue WHERE id=?').run(turn)
      }
      if (this.hasSteerSplits) this.db.prepare('DELETE FROM steer_reply_splits WHERE turn=?').run(turn)
      this.db.prepare('UPDATE queue_interrupt_guides SET interrupted=NULL WHERE item=? AND interrupted=?').run(guide.item!, turn)
      this.db.prepare("UPDATE queue SET state='pending',error='' WHERE id=?").run(guide.item!)
      this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(Date.now(), key)
    })
  }
  /** Split the live reply where the guide was accepted: the streamed prefix becomes a normal
   *  assistant message, so the guide sits between it and the continuation in seq order. */
  private recordSteerSplit(session: string, turn: string, consumed: string) {
    if (!this.hasSteerSplits) return
    const previous = this.db.prepare('SELECT consumed FROM steer_reply_splits WHERE turn=?').get(turn)?.consumed
    const prefix = typeof previous === 'string' ? previous : ''
    const segment = consumed.startsWith(prefix) ? consumed.slice(prefix.length) : consumed
    if (segment.trim()) {
      this.db.prepare(`INSERT INTO messages (id,session,role,text,created) VALUES (?,?,'assistant',?,?)`)
        .run(randomUUID(), session, segment, Date.now())
    }
    this.db.prepare(`INSERT INTO steer_reply_splits(turn,consumed,continuation,updated) VALUES (?,?,NULL,?)
      ON CONFLICT(turn) DO UPDATE SET consumed=excluded.consumed, continuation=NULL, updated=excluded.updated`)
      .run(turn, consumed, Date.now())
  }
  /** Remember the exact streamed continuation; a later settle can save it without re-slicing the reply. */
  saveSteerContinuation(turn: string, streamed: string) {
    if (!this.hasSteerSplits) return
    const split = this.db.prepare('SELECT consumed FROM steer_reply_splits WHERE turn=?').get(turn)?.consumed
    if (typeof split !== 'string' || !streamed.startsWith(split)) return
    this.db.prepare('UPDATE steer_reply_splits SET continuation=?,updated=? WHERE turn=?')
      .run(streamed.slice(split.length), Date.now(), turn)
  }
  /** Fallback for replies saved after a restart: remove the prefix already shown above the guide. */
  private steeredContinuation(text: string, consumed: string) {
    if (!consumed) return text
    if (text.startsWith(consumed)) return text.slice(consumed.length)
    const trimmed = consumed.trim()
    const at = trimmed ? text.indexOf(trimmed) : -1
    return at >= 0 ? text.slice(at + trimmed.length) : text
  }
  private steerSplit(turn: string) {
    if (!this.hasSteerSplits) return
    return this.db.prepare('SELECT consumed,continuation FROM steer_reply_splits WHERE turn=?').get(turn) as
      { consumed: string; continuation: string | null } | undefined
  }
  finishSteer(target: SessionRef, id: string, result: SteerResult, turn: string, consumed?: string) {
    if (result === 'unknown') return
    this.atomic(() => {
      const item = this.db.prepare(`SELECT * FROM queue WHERE session=? AND id=?
        AND state='uncertain' AND error='引导送达待确认'`).get(keyOf(target), id) as unknown as QueuedRow | undefined
      if (!item) return
      if (result === 'rejected') {
        this.db.prepare("UPDATE queue SET state='pending',error='' WHERE id=?").run(id)
        return
      }
      if (consumed !== undefined) this.recordSteerSplit(item.session, turn, consumed)
      this.recordUserMessage(item)
      const linked = this.db.prepare(`INSERT INTO queue_steered_messages(turn,message)
        SELECT id,? FROM queue WHERE session=? AND id=? AND state='running'`).run(id, item.session, turn)
      if (!linked.changes) throw new ServiceError(409, '引导对应的原轮已变化，请核对送达记录')
      this.comments.delivered(item.session, id)
      this.db.prepare('DELETE FROM queue WHERE id=?').run(id)
      this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(Date.now(), item.session)
    })
  }
  private saveSuccessfulReply(session: string, id: string, answer: RunResult, replyId: string = randomUUID(), trace?: TurnStep[]) {
    const attempt = this.nativeAttempt(id)
    const source = this.db.prepare('SELECT q.supplier,m.model FROM queue q LEFT JOIN queue_models m ON m.item=q.id WHERE q.id=?').get(id)
    const channel = source?.supplier === combinationSupplier ? attempt?.channel : undefined
    if (typeof source?.model === 'string' && channel !== undefined) this.saveCombinationActive(session, source.model, channel)
    const supplier = channel === undefined ? source?.supplier : channel
    if (session.startsWith('claude-code/')) this.db.prepare('DELETE FROM session_run_failures WHERE session=?').run(session)
    if (answer.nativeId) this.saveNativeThread(session, answer.nativeId, supplier == null ? null : String(supplier), answer.reportedUsage)
    const split = this.steerSplit(id)
    const replyText = split ? split.continuation ?? this.steeredContinuation(answer.text, split.consumed) : answer.text
    if (!attempt?.hostedCheckpoint?.finalExists && (replyText.trim() || !split)) {
      this.db.prepare(`INSERT INTO messages (id,session,role,text,model,created,usage) VALUES (?,?,'assistant',?,?,?,?)`)
        .run(replyId, session, replyText, answer.model, Date.now(), answer.usage ? JSON.stringify(answer.usage) : null)
      if (replyText.trim()) this.db.prepare(`INSERT INTO session_replies (session,reply) VALUES (?,?)
        ON CONFLICT(session) DO UPDATE SET reply=excluded.reply`).run(session, replyId)
    }
    if (trace?.length) {
      this.db.prepare('UPDATE messages SET trace=? WHERE session=? AND id=?').run(JSON.stringify(trace), session, id)
    }
    if (split && this.hasSteerSplits) this.db.prepare('DELETE FROM steer_reply_splits WHERE turn=?').run(id)
    this.comments.delivered(session, id, attempt?.hostedCheckpoint?.user ?? id)
    completePeerTask(this.db, id, answer, Date.now())
    this.db.prepare('DELETE FROM queue WHERE id=?').run(id)
  }
  private saveCombinationActive(session: string, model: string, channel: string | null) {
    this.db.prepare(`INSERT INTO combination_active VALUES (?,?,?)
      ON CONFLICT(session,model) DO UPDATE SET supplier=excluded.supplier`).run(session, model, channel)
  }
  private saveNativeThread(session: string, nativeId: string, supplier: string | null, usage?: MessageUsage) {
    const current = this.db.prepare('SELECT native_id,supplier FROM native_threads WHERE session=?').get(session)
    if (current && (current.native_id !== nativeId || current.supplier !== supplier)) this.rememberNativeThread(session)
    this.db.prepare(`INSERT INTO native_threads (session,native_id,reported_usage,supplier)
      VALUES (?,?,?,?)
      ON CONFLICT(session) DO UPDATE SET native_id=excluded.native_id, reported_usage=excluded.reported_usage, supplier=excluded.supplier`)
      .run(session, nativeId, usage ? JSON.stringify(usage) : null, supplier)
  }

  private rememberNativeThread(session: string) {
    this.db.prepare(`INSERT INTO native_thread_predecessors(session,position,native_id,supplier)
      SELECT session,COALESCE((SELECT MAX(p.position)+1 FROM native_thread_predecessors p WHERE p.session=t.session),0),
        native_id,supplier FROM native_threads t WHERE session=?`).run(session)
  }
  settle(target: SessionRef, id: string, answer: RunResult | { error: string; uncertain: boolean; claudeApiError?: boolean }, replyId?: string, trace?: TurnStep[]) {
    this.atomic(() => {
      const row = this.required(target)
      const active = this.db.prepare(`SELECT goal,sandbox,native_permission,approval_actor,approval_shared
        FROM queue WHERE id=? AND session=? AND state='running'`).get(id, row.key)
      if (!active) return
      if ('text' in answer) {
        this.completeSessionRenewal(id, answer.nativeId)
        this.saveSuccessfulReply(row.key, id, answer, replyId, trace)
        if (row.folder === terminalPlanFolder && !this.db.prepare('SELECT 1 FROM queue WHERE session=?').get(row.key)) {
          this.db.prepare('UPDATE sessions SET archived=1,parent=NULL WHERE key=?').run(row.key)
        }
        this.db.prepare(`UPDATE goal_wakes SET due=?,generation=?,rounds=CASE WHEN ?=0 THEN 0 ELSE rounds END,sandbox=?,
          native_permission=?,approval_actor=?,approval_shared=?
          WHERE session=? AND native_id=?`)
          .run(Date.now() + this.goalInterval(row.key), randomUUID(), active.goal!, active.sandbox ?? null,
            active.native_permission ?? null, active.approval_actor ?? null, active.approval_shared ? 1 : 0,
            row.key, answer.nativeId ?? '')
      } else {
        if (answer.claudeApiError) this.db.prepare('INSERT OR IGNORE INTO session_run_failures (session) VALUES (?)').run(row.key)
        this.db.prepare("UPDATE session_renewals SET state='failed',error=? WHERE turn=? AND state='pending'")
          .run(answer.error, id)
        if (active.goal) this.db.prepare('DELETE FROM goal_wakes WHERE session=?').run(row.key)
        // In-flight failures may add usage to the CLI session without leaving a response in LingNet.
        if (answer.uncertain) this.db.prepare('UPDATE native_threads SET reported_usage=NULL WHERE session=?').run(row.key)
        else completePeerTask(this.db, id, answer, Date.now())
        this.db.prepare('UPDATE queue SET state=?, error=? WHERE id=?').run(answer.uncertain ? 'uncertain' : 'failed', answer.error, id)
        // A retry starts a fresh reply; the pre-guide prefix is already in the transcript.
        if (this.hasSteerSplits) this.db.prepare('DELETE FROM steer_reply_splits WHERE turn=?').run(id)
      }
      this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(Date.now(), row.key)
    })
  }
  retry(target: SessionRef, id: string, viewer?: Viewer) {
    return this.atomic(() => {
      const session = keyOf(target)
      const row = this.db.prepare('SELECT approval_actor,state,goal FROM queue WHERE session=? AND id=?').get(session, id)
      const actor = row?.approval_actor
      if (actor && (!viewer?.superuser || viewer.id !== actor)) throw new ServiceError(403, '仅发起人可重试此消息')
      if (row?.state === 'pending' && row.goal === 0 && this.runtimeAvailable(target)) {
        const attempt = this.nativeAttempt(id)
        if (attempt?.modelBlocked === 'model' && !attempt.final) {
          // Bypass the model retry delay while keeping the original receipt and native thread.
          this.saveNativeAttempt(id, { ...attempt, dueAt: Date.now() })
          return
        }
        if (attempt?.modelBlocked === 'login' && !attempt.final) {
          // 显式重试表示用户已恢复登录；清除阻塞标记再投递。
          this.saveNativeAttempt(id, { ...attempt, modelBlocked: undefined, dueAt: 0 })
        }
      }
      const change = this.db.prepare(`UPDATE queue SET state='pending', error='' WHERE session=? AND id=? AND state='failed' AND goal=0`).run(session, id)
      if (!change.changes) throw new ServiceError(409, '这条消息当前不能重试')
      const failed = this.nativeAttempt(id)
      if (failed?.modelBlocked === 'login' && !failed.final) {
        this.saveNativeAttempt(id, { ...failed, modelBlocked: undefined, dueAt: 0 })
      }
      this.db.prepare('UPDATE peer_task_turns SET result=NULL,started=NULL,finished=NULL WHERE id=?').run(id)
    })
  }
  removeQueued(target: SessionRef, id: string) {
    if (this.db.prepare(`SELECT 1 FROM queue q JOIN peer_task_turns t ON t.id=q.id
      WHERE q.session=? AND q.id=? AND q.state='pending'`).get(keyOf(target), id)) {
      this.requestPeerCancellation(id)
      return
    }
    this.atomic(() => {
      const now = Date.now()
      this.recordControlSettlement(keyOf(target), id, now, true)
      this.recordTriggerCancellation(keyOf(target), id, now)
      const change = this.db.prepare(`DELETE FROM queue WHERE session=? AND id=? AND state NOT IN ('running','uncertain')
        AND NOT EXISTS(SELECT 1 FROM queue_policy WHERE item=queue.id AND lease_until>?)`).run(keyOf(target), id, now)
      if (!change.changes) throw new ServiceError(409, '这条消息当前不能移除')
      this.db.prepare('DELETE FROM queue_plan_sources WHERE item=? AND NOT EXISTS(SELECT 1 FROM messages WHERE id=?)').run(id, id)
    })
  }
  archive(target: SessionRef, viewer?: Viewer) {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      this.requireRenewalIdle(row.key)
      this.db.prepare('UPDATE sessions SET parent=? WHERE parent=?').run(row.parent, row.key)
      this.db.prepare('UPDATE sessions SET archived=1, parent=NULL WHERE key=?').run(row.key)
      return this.entry(this.required(target), viewer)
    })
  }
  rename(target: SessionRef, name: string, viewer?: Viewer) {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      this.db.prepare('UPDATE sessions SET name=? WHERE key=?').run(name, row.key)
      this.draftTitleReceipts.removeSession(row.key)
      return this.entry(this.required(target), viewer)
    })
  }
  /** 置顶只影响独立视图的收集，不改变会话所属分组、父子关系或组内顺序。 */
  setSessionPinned(target: SessionRef, pinned: boolean, viewer?: Viewer): Session {
    return this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      if (row.archived) throw new ServiceError(409, '已归档的会话不能置顶')
      if (pinned) {
        // 新置顶的会话排到最前；已有的手动位置保持不变。
        const top = this.db.prepare('SELECT COALESCE(MIN(pinned_rank),0)-1 AS rank FROM sessions WHERE pinned=1 AND key<>?')
          .get(row.key)!.rank
        this.db.prepare('UPDATE sessions SET pinned=1,pinned_rank=COALESCE(pinned_rank,?) WHERE key=?').run(top, row.key)
      } else {
        this.db.prepare('UPDATE sessions SET pinned=0,pinned_rank=NULL WHERE key=?').run(row.key)
      }
      return this.entry(this.required(target), viewer)
    })
  }
  /** 置顶视图有独立的顺序；移动一项绝不会改动会话所属分组或组内位置。 */
  orderPinned(target: SessionRef, relative: SessionRef | null, after: boolean, viewer?: Viewer): void {
    this.atomic(() => {
      const row = this.required(target)
      this.requireFolderRole(row.folder, 'edit', viewer)
      if (row.archived || !row.pinned) throw new ServiceError(409, '置顶状态已变化，请刷新后重试')
      if (relative && keyOf(relative) === row.key) throw new ServiceError(409, '不能把会话移动到自身')
      if (relative) {
        this.requireSessionRole(relative, 'read', viewer)
        if (!this.required(relative).pinned) throw new ServiceError(409, '目标会话未置顶，请刷新后重试')
      }
      const order = this.db.prepare(`SELECT key FROM sessions WHERE pinned=1 AND archived=0
        ORDER BY pinned_rank IS NULL,pinned_rank,updated DESC,key`).all().map(item => String(item.key))
      const next = order.filter(key => key !== row.key)
      const at = relative ? next.indexOf(keyOf(relative)) : next.length
      if (relative && at < 0) throw new ServiceError(409, '目标会话已不在置顶视图，请刷新后重试')
      next.splice(at + Number(relative !== null && after), 0, row.key)
      const rank = this.db.prepare(`UPDATE sessions SET pinned_rank=? WHERE key=?`)
      next.forEach((key, index) => rank.run(index, key))
    })
  }
  legacyPrivateCardCounts() {
    const row = this.db.prepare(`SELECT COUNT(CASE WHEN kind='memo' THEN 1 END) AS memos,
      COUNT(CASE WHEN kind='excerpt' THEN 1 END) AS excerpts FROM personal_cards`).get()!
    return { memos: Number(row.memos), excerpts: Number(row.excerpts) }
  }
  legacyPrivateCardSource() {
    const matches = this.db.prepare("SELECT id FROM workspace_migrations WHERE id GLOB 'legacy-private-cards:*'").all()
    if (matches.length > 1) throw new ServiceError(409, '权限预演存在多个私人卡片来源摘要')
    return (matches[0]?.id as string | undefined)?.slice('legacy-private-cards:'.length)
  }
  legacyPrivateScopeSeal() {
    const matches = this.db.prepare("SELECT id FROM workspace_migrations WHERE id GLOB 'legacy-private-scope:*'").all()
    if (!matches.length) return undefined
    const seal: { documents?: string; cards?: string } = {}
    for (const row of matches) {
      const [, category, digest] = /^legacy-private-scope:(documents|cards):([a-f0-9]{64})$/.exec(String(row.id)) ?? []
      if ((category !== 'documents' && category !== 'cards') || !digest || seal[category]) {
        throw new ServiceError(409, '权限预演私人迁移范围摘要无效')
      }
      seal[category] = digest
    }
    return seal
  }
  saveMemo(target: SessionRef, text: string, memoId?: string, viewer?: Viewer): Memo {
    const row = this.required(target)
    this.requireFolderRole(row.folder, 'read', viewer)
    return this.cards.saveMemo(row.key, text, memoId, viewer)
  }
  removeMemo(target: SessionRef, id: string, viewer?: Viewer) {
    this.requireSessionRole(target, 'read', viewer)
    this.cards.remove('memo', keyOf(target), id, viewer)
  }
  saveExcerpt(target: SessionRef, id: string, text: string, viewer?: Viewer): Excerpt {
    const row = this.required(target)
    this.requireFolderRole(row.folder, 'read', viewer)
    return this.cards.saveExcerpt(row.key, id, text, viewer)
  }
  removeExcerpt(target: SessionRef, id: string, viewer?: Viewer) {
    this.requireSessionRole(target, 'read', viewer)
    this.cards.remove('excerpt', keyOf(target), id, viewer)
  }
  queuedFiles(item: Pick<QueuedRow, 'session' | 'attachments'>): (IncomingFile & { id: string })[] {
    const refs: Attachment[] = JSON.parse(item.attachments)
    if (!refs.length) return []
    const owned = this.db.prepare(`SELECT a.* FROM attachments a JOIN attachment_owners o ON o.attachment=a.id
      WHERE a.id=? AND o.session=?`)
    return refs.map(ref => {
      const file = owned.get(ref.id, item.session) as unknown as (IncomingFile & { id: string }) | undefined
      if (!file) throw new ServiceError(409, `附件已丢失，请重新添加「${ref.name}」`)
      return file
    })
  }

  dshAttachmentReferences(session: string) {
    return this.db.prepare(`SELECT r.attachment, r.directory, r.filename
      FROM dsh_attachment_references r JOIN attachment_owners o
      ON o.attachment=r.attachment AND o.session=r.session WHERE r.session=? ORDER BY r.rowid`)
      .all(session) as { attachment: string; directory: string; filename: string }[]
  }

  unindexedDshAttachments(session: string) {
    return this.db.prepare(`SELECT DISTINCT a.id AS attachment, a.name
      FROM messages m JOIN json_each(m.attachments) j
      JOIN attachment_owners o ON o.session=m.session AND o.attachment=json_extract(j.value,'$.id')
      JOIN attachments a ON a.id=o.attachment
      WHERE m.session=? AND m.role='user' AND NOT EXISTS (
        SELECT 1 FROM dsh_attachment_references r WHERE r.session=o.session AND r.attachment=o.attachment
      )`).all(session) as { attachment: string; name: string }[]
  }

  rememberDshAttachment(session: string, attachment: string, directory: string, filename: string) {
    this.db.prepare(`INSERT OR IGNORE INTO dsh_attachment_references
      SELECT session, attachment, ?, ? FROM attachment_owners WHERE session=? AND attachment=?`)
      .run(directory, filename, session, attachment)
  }

  dshAttachmentBytes(session: string, attachment: string) {
    const row = this.db.prepare(`SELECT a.bytes FROM attachments a JOIN attachment_owners o
      ON o.attachment=a.id WHERE o.session=? AND a.id=?`).get(session, attachment)
    return row?.bytes instanceof Uint8Array ? row.bytes : undefined
  }

  private addAttachment(session: string, file: IncomingFile): Attachment {
    const item = { id: randomUUID(), name: file.name, type: imageMime(file.bytes) ?? file.type, size: file.bytes.byteLength }
    this.db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?)').run(item.id, item.name, item.type, file.bytes)
    if (file.type !== item.type) {
      this.db.prepare('INSERT INTO attachment_source_types VALUES (?,?)').run(item.id, file.type)
    }
    this.db.prepare('INSERT INTO attachment_owners VALUES (?,?)').run(item.id, session)
    return item
  }

  attachment(id: string, viewer?: Viewer) {
    if (viewer) {
      const row = this.db.prepare('SELECT s.folder FROM attachment_owners a JOIN sessions s ON s.key=a.session WHERE a.attachment=?').get(id)
      if (typeof row?.folder !== 'string' || !this.sharing.role(row.folder, viewer)) return undefined
    }
    return this.db.prepare('SELECT * FROM attachments WHERE id=?').get(id) as unknown as IncomingFile | undefined
  }
  private seed() {
    this.atomic(() => {
      const insertFolder = this.db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)')
      insertFolder.run('product', 'CodeYun 研发', 'codex', '#466fce')
      insertFolder.run('studio', '产品与交互', 'claude-code', '#9b6cbd')
      const now = Date.now()
      const rows: [Harness, string, string, string, string | null, number][] = [
        ['codex', 'workbench', '灵网工作台', 'product', null, now],
        ['codex', 'queue', '队列与断线恢复', 'product', 'codex/workbench', now - 390000],
        ['claude-code', 'layout', '移动端输入体验', 'studio', null, now - 950000],
        ['claude-code', 'review', '设计验收记录', 'studio', null, now - 1600000],
      ]
      for (const [ai, id, name, folder, parent, updated] of rows)
        this.db.prepare('INSERT INTO sessions (key, ai, id, folder, name, parent, updated, archived) VALUES (?, ?, ?, ?, ?, ?, ?, 0)').run(keyOf({ ai, id }), ai, id, folder, name, parent, updated)
      const put = this.db.prepare('INSERT INTO messages (id,session,role,text,model,created) VALUES (?,?,?,?,?,?)')
      put.run('p1', 'codex/workbench', 'user', '把会话树、待发队列和备忘整理到统一工作台。', '', now - 240000)
      put.run('p2', 'codex/workbench', 'assistant', '### 会话工作台\n\n左侧展开分组和子会话，中间查看消息，右侧可以打开备忘与会话摘录。\n\n- **新建子会话**：右键会话，沿用会话自身的 harness。\n- **离线发送**：浏览器先保存消息和附件，联网后接续提交。\n- **临时扩展输入框**：拖动上沿，发送后恢复自动高度。', '演示回复', now - 180000)
      put.run('p3', 'codex/workbench', 'user', '移动端也保留会话标题，键盘出现时发送按钮要可见。', '', now - 130000)
      put.run('p4', 'codex/workbench', 'assistant', '标题放在对话顶部。内容较长时，输入框内部滚动，发送按钮留在底部操作栏。', '演示回复', now - 70000)
      put.run('q1', 'codex/queue', 'assistant', '待发送的消息按会话顺序处理。执行状态不明确时保留待确认记录。', '演示回复', now - 390000)
      put.run('l1', 'claude-code/layout', 'assistant', '触摸设备使用统一的附件入口与独立的拖拽区域。', '演示回复', now - 950000)
      this.db.prepare('INSERT INTO memos VALUES (?, ?, ?, ?)').run('codex/workbench', randomUUID(), '核对窄屏、离线和重启后的队列一致性。', now)
    })
  }
}
