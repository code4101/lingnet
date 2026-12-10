import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { LegacyCheckpoint, SessionRef } from '../src/domain.ts'
import { Repository, type IncomingFile } from '../server/repository.ts'
import { writeCandidate } from '../server/legacy-stage.ts'
import { stageLegacyAcl } from '../server/legacy-acl.ts'
import { planLegacyContinuation } from '../server/legacy-outbox.ts'
import type { AclBinding } from '../server/acl-binding.ts'
import type { LegacyCheckpointImage } from '../server/legacy-reader.ts'
import type { RunResult } from '../server/harness.ts'
import { backupWorkspace, databaseName } from '../server/storage-snapshot.ts'

export const rollbackTextFile = { name: '回切 "附件".txt', type: 'text/plain', bytes: Buffer.from('\ufeff回切附件原文\r\n第二行\t。') }
export const rollbackImageFile = { name: '回切图片.png', type: 'image/png',
  bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64') }
export const rollbackPdfFile = { name: '回切文档.pdf', type: 'application/pdf', bytes: Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n' +
  '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\n%%EOF') }

export function rollbackWireFiles(files: IncomingFile[]) {
  return files.map(({ name, type, bytes }, index) => ({ name, type, id: 'rollback-file-' + index, size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), base64: Buffer.from(bytes).toString('base64') }))
}

export async function stoppedNativeTurnBackup(root: string, session: SessionRef, prompt: string, answer: RunResult, supplier?: string,
  successor?: { prompt: string; answer: RunResult; supplier?: string; files?: IncomingFile[] }) {
  const source = join(root, 'rollback-source')
  const archive = join(root, 'rollback-backup')
  await mkdir(source)
  const repo = new Repository(join(source, databaseName('native')), false, false, true)
  try {
    const folder = repo.createFolder('Isolated workspace', session.ai)
    repo.submit('native-post-takeover', { draft: { ...session, folder: folder.id, parent: null } }, prompt, [],
      undefined, supplier ? { supplier, allowed: [answer.model], requested: answer.model } : undefined)
    repo.claim()
    repo.settle(session, 'native-post-takeover', answer)
    if (successor) {
      repo.submit('native-successor', { session }, successor.prompt, successor.files ?? [], undefined, successor.supplier
        ? { supplier: successor.supplier, allowed: [successor.answer.model], requested: successor.answer.model } : undefined)
      repo.claim()
      repo.settle(session, 'native-successor', successor.answer)
    }
  } finally { repo.close() }
  return { archive, ...await backupWorkspace('native', source, archive) }
}

export async function verifyOldNativeReport(report: { session: SessionRef }, env: NodeJS.ProcessEnv,
  base: number, prompt: string, answer: string, successor?: { prompt: string; answer: string; files?: IncomingFile[] }) {
  const python = process.env.LINGNET_TEST_LEGACY_PYTHON
  const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
  if (!python || !legacy) return
  await promisify(execFile)(python, ['-B', '-c', [
    'import json, sys',
    'from lingnet.web_rollback_native import verify_native_reports',
    'report = json.loads(sys.argv[1]); base = int(sys.argv[2]); turns = json.loads(sys.argv[3])',
    'ref = report["session"]; ai, sid = ref["ai"], ref["id"]',
    'session = {**ref, "base": base, "completed": [{"messages": [{"text": p, "attachments": files}, {"text": a}]} for p, a, files in turns]}',
    'coverage = verify_native_reports([session], [report])[(ai, sid)]',
    'assert coverage["positions"][0] == base and len(coverage["positions"]) == 2 * len(turns)',
  ].join('\n'), JSON.stringify(report), String(base),
    JSON.stringify([[prompt, answer, []], ...(successor ? [[successor.prompt, successor.answer, rollbackWireFiles(successor.files ?? [])]] : [])])], {
    cwd: legacy, env: { ...process.env, ...env, PYTHONUTF8: '1', PYTHONPATH: legacy }, windowsHide: true, timeout: 12_000,
  })
}

export async function takeoverCandidate(root: string, target: SessionRef, cwd: string, checkpoint: LegacyCheckpoint,
  binding: AclBinding = { issuer: 'codeyun', origin: 'http://127.0.0.1:5191', verifier: 'http://127.0.0.1:5192/identity' },
  pending?: { target: SessionRef; nextCwd: string },
  accepted?: { files: IncomingFile[]; nativeText: string; images?: LegacyCheckpointImage[] }) {
  const suffix = target.ai + '-' + checkpoint.runId
  const batch = join(root, suffix + '-batch')
  const mapped = join(root, suffix + '-acl')
  const source = { id: 'proof', name: '接管验收', harness: target.ai, writable: false, color: '#6e8099' }
  const sourceSession = { ...target, name: '历史续流', folder: source.id, parent: null, cwd, updatedAt: checkpoint.startedAt,
    legacyPermissionMode: typeof checkpoint.options.permission_mode === 'string' ? checkpoint.options.permission_mode : undefined,
    status: 'idle', archived: false, memoCount: 0, queueCount: 0 } as const
  const receipts = [{ source: 'outbox', id: 'old-submission', requestId: 'old-request', delivered: checkpoint.delivered }] as const
  const pendingSession = pending && { ...sourceSession, ...pending.target, name: '旧队列恢复',
    legacyPermissionMode: undefined, model: 'gpt-5.5', effort: 'low' }
  const manifest = { format: 'lingnet-legacy-history-batch-v1',
    sessions: [{ source: sourceSession }, ...(pendingSession ? [{ source: pendingSession,
      controlSuppliers: { 'old-model-reset': 'backup' } }] : [])],
    folders: [{ source, acl: { owner: 'source-owner', grants: { manage: ['source-owner'], edit: [], read: [] } } }],
    messages: 1, attachments: 0 }
  await writeCandidate(batch, async file => {
    const repo = new Repository(file)
    try {
      const writer = repo.beginLegacyBatch()
      writer.add({ session: sourceSession, folder: source, receipts: [...receipts],
        messages: [{ message: { id: 'history-record', role: accepted ? 'user' : 'assistant',
          text: accepted ? checkpoint.prompt : '已核对先前进度', createdAt: checkpoint.startedAt }, files: [] }],
        checkpoint: { checkpoint, plan: planLegacyContinuation(target, checkpoint, [...receipts], true),
          files: accepted?.files ?? [{ name: '迁移附件.txt', type: 'text/plain', bytes: Buffer.from('takeover-attachment-marker') }],
          ...(accepted ? { nativeDocumentText: accepted.nativeText, nativeImageInputs: accepted.images } : {}) },
      })
      if (pendingSession && pending) {
        const id = 'old-pending', requestId = 'old-pending-request'
        const resetId = 'old-model-reset', resetRequest = 'old-model-reset-request'
        writer.add({ session: pendingSession, folder: source, messages: [],
          receipts: [{ source: 'outbox', id, requestId, delivered: null },
            { source: 'outbox', id: resetId, requestId: resetRequest, delivered: null }],
          outbox: {
            state: { manualPaused: true, turnStatus: null, failedTurn: false, settings: {}, autoplan: false, hasDeliveryMetadata: true },
            rows: [{ metadata: { id: resetId, requestId: resetRequest, state: 'pending', kind: 'model', channel: 'chat',
              steer: false, editing: false, control: { model: '', effort: '', resource: 'legacy-backup',
                cwd: pending.nextCwd, permission_mode: 'danger-full-access' } },
              text: '', createdAt: checkpoint.startedAt - 1, files: [], comments: [],
              controlSupplier: 'backup',
            }, { metadata: { id, requestId, state: 'pending', kind: 'message', channel: 'chat', steer: false, editing: false },
              text: 'lingnet smoke prompt hosted-pending-restore', createdAt: checkpoint.startedAt,
              files: [{ name: 'hosted-pending-proof.txt', type: 'text/plain', bytes: Buffer.from('pending fixture attachment') }],
              comments: [],
            }],
          },
        })
      }
      writer.seal(createHash('sha256').update(JSON.stringify(manifest)).digest('hex'))
    } finally { repo.close() }
    return { manifest, result: undefined }
  })
  await stageLegacyAcl(batch, mapped, { target: binding,
    accounts: [{ source: 'source-owner', target: 'test-owner' }], superuserOnly: [] })
  return mapped
}
