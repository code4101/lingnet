import assert from 'node:assert/strict'
import test from 'node:test'
import { matchLegacyClaudeEvidence } from '../server/legacy-claude-evidence.ts'
import { claudeTakeoverFixtureAvailable, rehearseQuietClaudeThread, rehearseTerminalClaudePlan,
  runClaudeTakeoverFixture } from './legacy-claude-takeover-fixture.ts'

test('Claude evidence requires the latest matching human input and a connected terminal assistant record', () => {
  const sessionId = '84a659e3-ff4b-4910-95bf-960ba881d08e'
  const row = { session_id: 'old-peer', started_at: 100, instruction: '诊断', requester: { id: 'peer' } }
  const user = { type: 'user', sessionId, uuid: '996aae29-047d-4f2a-bab1-958cf1812d83',
    timestamp: new Date(100_000).toISOString(), message: { role: 'user', content: 'peer：\n\n诊断' } }
  const attachment = { type: 'attachment', sessionId, uuid: '7e4d81c4-7ce4-48da-97cd-a95b1cf3a14f',
    parentUuid: user.uuid, attachment: { type: 'environment' } }
  const assistant = { type: 'assistant', sessionId, uuid: '9c7aae05-09eb-4e0a-9c2e-ba4a6c9d6a80',
    parentUuid: attachment.uuid, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '完成' }] } }
  const log = (...records: object[]) => Buffer.from(records.map(record => JSON.stringify(record) + '\n').join(''))
  const match = (...records: object[]) => matchLegacyClaudeEvidence(row, sessionId, sessionId, log(...records))
  assert.deepEqual(match(user, attachment, assistant), { nativeId: sessionId, final: '完成' })
  assert.deepEqual(match(user, assistant), { nativeId: sessionId })
  assert.deepEqual(match(user, attachment, { ...assistant, message: { ...assistant.message, stop_reason: null } }), { nativeId: sessionId })
  assert.equal(match(user, { ...attachment, attachment: { type: 'queued_command' } }, assistant), undefined)
  assert.equal(match(user, attachment, assistant, { ...user, uuid: 'a21cc903-7750-4ac7-b2b1-ce091cc3557d',
    message: { role: 'user', content: '后续请求' } }), undefined)
  assert.equal(match({ ...user, timestamp: new Date(99_999).toISOString() }), undefined)
  assert.equal(matchLegacyClaudeEvidence(row, undefined, sessionId, log(user)), undefined)
  assert.equal(matchLegacyClaudeEvidence(row, sessionId, sessionId, log(user).subarray(0, -1)), undefined)
  const guides = [{ id: 'child', prompt: '并入的补充' }]
  const queued = { ...attachment, attachment: { type: 'queued_command', prompt: [{ type: 'text', text: guides[0]!.prompt }] } }
  const withGuide = (...records: object[]) => matchLegacyClaudeEvidence(row, sessionId, sessionId, log(...records), guides)
  assert.deepEqual(withGuide(user, queued, assistant), { nativeId: sessionId, final: '完成', mergedTurns: ['child'] })
  assert.deepEqual(withGuide(user, queued), { nativeId: sessionId, mergedTurns: ['child'] })
  assert.deepEqual(withGuide(user, queued, { ...assistant, parentUuid: user.uuid }),
    { nativeId: sessionId, mergedTurns: ['child'] })
  assert.equal(withGuide(user, attachment, assistant), undefined)
  assert.equal(withGuide(user, { ...queued, parentUuid: 'unrelated' }, assistant), undefined)
  assert.equal(withGuide(user, queued, queued, assistant), undefined)
})

test('real Claude Code takes over confirmed work and rolls back both a saved answer and a live turn', {
  skip: !claudeTakeoverFixtureAvailable, timeout: 65_000,
}, () => runClaudeTakeoverFixture())

test('real Claude Code continues the original idle thread from a stopped legacy mirror', {
  skip: !claudeTakeoverFixtureAvailable, timeout: 65_000,
}, rehearseQuietClaudeThread)

test('real Claude Code plans terminal messages within each control boundary', {
  skip: !process.env.LINGNET_SMOKE_CLAUDE, timeout: 30_000,
}, rehearseTerminalClaudePlan)
