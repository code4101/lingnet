import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import type { ToolApproval } from '../src/domain.ts'
import { ClaudePermissions } from '../server/claude-permissions.ts'
import { ClaudeSteering, claudeInput } from '../server/claude-steering.ts'
import type { SteerTurn } from '../server/harness.ts'
import { afterFailure, initialAttempt } from '../server/native-recovery.ts'
import { Repository } from '../server/repository.ts'
import { ToolApprovals } from '../server/tool-approvals.ts'

const writeRequest = (id: string, tool = 'Write', input = { file_path: '/project/test.txt', content: 'safe text' }) => ({
  type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input },
})

test('Claude guidance requires a matching replay and preserves the completed result if the receipt is lost', async () => {
  const written: { uuid: string; session_id: string }[] = []
  const stdin = new Writable({ write(chunk, _encoding, callback) { written.push(JSON.parse(chunk.toString())); callback() } })
  let steer: SteerTurn | undefined
  const flow = new ClaudeSteering(stdin, { ai: 'claude-code', prompt: 'Original', signal: new AbortController().signal,
    delta() {}, steerReady(value) { steer = value } })
  flow.read({ type: 'system', subtype: 'init', session_id: 'native-guidance' })
  assert.ok(steer)
  const pending = steer('Guidance', [])
  const { uuid, session_id } = written[0]!
  flow.read({ type: 'user', isReplay: true, uuid, session_id: 'different-thread' })
  flow.read({ type: 'user', isReplay: false, uuid, session_id })
  assert.equal(flow.read({ type: 'result', subtype: 'success', session_id, result: 'Original answer' }), false)
  assert.equal(flow.completedBeforeDisconnect()?.result, 'Original answer')
  flow.close()
  assert.equal(await pending, 'unknown')
  assert.equal(steer, undefined)
  stdin.end()
})

test('a Claude result accounts for exactly the prompts merged into that CLI turn', async () => {
  const session = 'native-guidance'
  const initial = JSON.parse(claudeInput('Original')).uuid
  assert.match(initial, /^[0-9a-f-]{36}$/)
  let written = ''
  const stdin = new Writable({ write(chunk, _encoding, done) { written = JSON.parse(chunk.toString()).uuid; done() } })
  let steer: SteerTurn | undefined
  const flow = new ClaudeSteering(stdin, { ai: 'claude-code', prompt: 'Original', signal: new AbortController().signal,
    delta() {}, steerReady(value) { steer = value } })
  flow.read({ type: 'system', subtype: 'init', session_id: session })
  const guide = async () => {
    const receipt = steer!('Guidance', [])
    flow.read({ type: 'user', isReplay: true, uuid: written, session_id: session })
    assert.equal(await receipt, 'accepted')
    return written
  }
  const merged = await guide()
  const following = steer!('New turn', [])
  const result = { type: 'result', subtype: 'success', session_id: session, user_message_uuid: initial,
    user_message_uuids: [initial, merged, merged], uuid: 'result-one', result: 'Original and guidance' }
  assert.equal(flow.read(result), false)
  assert.equal(flow.read({ ...result }), false)
  flow.read({ type: 'user', isReplay: true, uuid: written, session_id: session })
  assert.equal(await following, 'accepted')
  const last = { ...result, user_message_uuid: written, user_message_uuids: [written], uuid: 'result-two', result: 'New answer' }
  assert.equal(flow.read(last), true)
  assert.equal(last.result, 'Original and guidance\n\nNew answer')
  assert.equal(steer, undefined)
  stdin.end()
})

test('Claude tool decisions are bound to the live request and return only the reviewed input', async () => {
  const state = { requests: [] as ToolApproval[], messages: [] as object[] }
  const approval = new ToolApprovals(items => { state.requests = items })
  const protocol = new ClaudePermissions(approval.request, message => state.messages.push(message), () => {})
  const request = writeRequest('cli-1')
  protocol.read(request)
  protocol.read(request)
  assert.equal(state.requests.length, 1)
  assert.ok(protocol.waiting)
  assert.deepEqual(JSON.parse(state.requests[0]!.input), request.request.input)
  const id = state.requests[0]!.id
  assert.equal(approval.decide(id, true), true)
  assert.equal(approval.decide(id, false), false)
  await setImmediate()
  protocol.read(request)
  assert.deepEqual(state.messages, [{ type: 'control_response', response: {
    subtype: 'success', request_id: request.request_id, response: { behavior: 'allow', updatedInput: request.request.input },
  } }])
  assert.deepEqual(state.requests, [])
  assert.equal(protocol.waiting, false)
})

test('Claude denies unsupported tools and oversized payloads, and forgets canceled or closed approvals', async () => {
  const state = { requests: [] as ToolApproval[], messages: [] as object[] }
  const approval = new ToolApprovals(items => { state.requests = items })
  const protocol = new ClaudePermissions(approval.request, message => state.messages.push(message), () => {})
  protocol.read(writeRequest('unsupported', 'Bash'))
  protocol.read(writeRequest('oversized', 'Write', { file_path: '/project/test.txt', content: 'a'.repeat(16000) }))
  assert.equal(state.messages.length, 2)
  assert.equal(state.requests.length, 0)
  assert.match(JSON.stringify(state.messages), /"behavior":"deny"/)

  protocol.read(writeRequest('cancel'))
  const canceled = state.requests[0]!.id
  protocol.read({ type: 'control_cancel_request', request_id: 'cancel' })
  assert.equal(approval.decide(canceled, true), false)
  protocol.read(writeRequest('close'))
  const closed = state.requests[0]!.id
  protocol.close()
  assert.equal(approval.decide(closed, true), false)
  await setImmediate()
  assert.equal(state.messages.length, 2)
  assert.deepEqual(state.requests, [])
  assert.equal(protocol.waiting, false)
})

test('hosted Claude file approvals cannot name a path outside the session directory', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-claude-file-permissions-'))
  const cwd = join(scratch.path, 'workspace')
  mkdirSync(cwd)
  symlinkSync(scratch.path, join(cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const state = { requests: [] as ToolApproval[], messages: [] as object[] }
  const approvals = new ToolApprovals(items => { state.requests = items })
  const protocol = new ClaudePermissions(approvals.request, message => state.messages.push(message), () => {}, cwd)
  protocol.read(writeRequest('parent', 'Read', { file_path: '../private.txt', content: '' }))
  protocol.read(writeRequest('link', 'Write', { file_path: 'escape/private.txt', content: 'test' }))
  assert.equal(state.requests.length, 0)
  assert.equal(state.messages.length, 2)
  protocol.read(writeRequest('accepted', 'Write', { file_path: 'project-notes.txt', content: 'test' }))
  assert.equal(state.requests[0]?.tool, 'Write')
  protocol.close()
})

test('Claude keeps the selected approval mode when automatic recovery opens another thread', () => {
  for (const enabled of [true, false]) {
    const attempt = { ...initialAttempt({ nativeId: 'previous-thread' }), retries: 3, toolApprovals: enabled }
    const next = afterFailure(attempt, 'stream disconnected', 100, 100, 3)
    assert.equal(next.nativeId, undefined)
    assert.equal(next.phase, 'handoff')
    assert.equal(next.toolApprovals, enabled)
  }
})

test('a persisted Claude attempt from the earlier approval format retains its policy', () => {
  const repo = new Repository(':memory:', false, false, true)
  try {
    repo.ensureFolder('claude', 'Claude Code', 'claude-code', '#9b6cbd')
    const draft = { ai: 'claude-code', id: 'approval-migration', folder: 'claude', parent: null } as const
    repo.submit('old-approval', { draft }, '继续历史操作', [])
    const previous = { ...initialAttempt({ nativeId: 'original-thread' }), claudeApprovals: true }
    repo.saveNativeAttempt('old-approval', previous)
    assert.equal(repo.claim()?.attempt?.toolApprovals, true)
  } finally { repo.close() }
})

test('an earlier workspace upgrades pending approvals as private to their submitting administrator', () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-host-approval-'))
  const path = join(scratch.path, 'native.sqlite')
  const owner = { id: 'owner', name: 'Owner', superuser: true }
  const other = { id: 'other', name: 'Other', superuser: true }
  const target = { ai: 'claude-code', id: 'approval-proof' } as const
  try {
    const repo = new Repository(path, false, false, true, true)
    try {
      const { id: folder } = repo.createFolder('私人审批', target.ai, owner)
      const selection = { draft: { ...target, folder, parent: null } }
      repo.submit('approval-owner', selection, '写入测试文件', [], owner, { allowed: [], hostToolApproval: true })
      assert.throws(() => repo.beginQueueEdit(target, 'approval-owner', other), { status: 403 })
      assert.deepEqual(repo.captureQueuePlan(target, owner).rows, [])
      assert.throws(() => repo.replaceFolderPermissions(folder, { manage: ['owner'], edit: [], read: ['reader'] }, owner), { status: 409 })
    } finally { repo.close() }
    const oldSchema = new DatabaseSync(path)
    try { oldSchema.exec('ALTER TABLE queue DROP COLUMN approval_shared') } finally { oldSchema.close() }
    const reopened = new Repository(path, false, false, true, true)
    try {
      const claimed = reopened.claim()
      assert.equal(claimed?.item.approval_actor, owner.id)
      assert.equal(claimed?.item.approval_shared, 0)
      assert.equal(reopened.canDecideHostedApproval(owner, owner.id, false), true)
      assert.equal(reopened.canDecideHostedApproval(other, owner.id, false), false)
    } finally { reopened.close() }
  } finally { scratch.remove() }
})

test('shared approval scope survives restart and ACL changes without granting senders more rights', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-shared-approval-'))
  const path = join(scratch.path, 'native.sqlite')
  const owner = { id: 'owner', name: 'Owner', superuser: true }
  const editor = { id: 'editor', name: 'Editor', superuser: false }
  const target = { ai: 'claude-code', id: 'shared-approval-proof' } as const
  const repo = new Repository(path, false, false, true, true)
  try {
    const { id: folder } = repo.createFolder('共享审批', target.ai, owner)
    const selection = { draft: { ...target, folder, parent: null } }
    const shared = { allowed: [], hostToolApproval: 'shared' as const }
    assert.throws(() => repo.submit('wrong-scope', selection, '测试', [], owner, shared), { status: 403 })
    repo.replaceFolderPermissions(folder, { manage: ['owner'], edit: ['editor'], read: [] }, owner)
    assert.throws(() => repo.submit('wrong-authority', selection, '测试', [], editor, shared), { status: 403 })
    repo.submit('approval-shared', selection, '测试', [], owner, shared)
    // 审批进行中仍可随时移组，移组不改变审批归属。
    const spare = repo.createFolder('临时分组', target.ai, owner)
    assert.equal(repo.placeSession(target, { sourceFolder: folder, folder: spare.id, parent: null, relative: null, after: true }, owner).folder, spare.id)
    assert.equal(repo.placeSession(target, { sourceFolder: spare.id, folder, parent: null, relative: null, after: true }, owner).folder, folder)
    assert.throws(() => repo.submit('approval-shared', selection, '测试', [], owner, { ...shared, hostToolApproval: true }), { status: 409 })
    repo.replaceFolderPermissions(folder, { manage: ['owner'], edit: [], read: ['editor'] }, owner)
    assert.throws(() => repo.requireSessionRole(target, 'edit', editor), { status: 403 })
  } finally { repo.close() }
  const reopened = new Repository(path, false, false, true, true)
  try {
    const claimed = reopened.claim()
    assert.equal(claimed?.item.approval_actor, owner.id)
    assert.equal(claimed?.item.approval_shared, 1)
    assert.equal(reopened.canDecideHostedApproval(editor, owner.id, true), true)
    assert.equal(reopened.canDecideHostedApproval(editor, owner.id, false), false)
  } finally { reopened.close() }
})
