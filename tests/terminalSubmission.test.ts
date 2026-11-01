import assert from 'node:assert/strict'
import test from 'node:test'
import { TerminalSubmission } from '../lingnet/web/terminalSubmission.ts'

test('rapid Enter presses produce one active submission', () => {
  const gate = new TerminalSubmission()
  const first = gate.begin('session', [{ text: '图片问题' }, { path: '/image.png' }])!
  assert.ok(first.requestId)
  for (let i = 0; i < 10; i++) assert.equal(gate.begin('session', [{ text: '图片问题' }]), null)
  gate.finish(first, true)
})

test('failed response retries the same request, successful resubmission gets a new identity', () => {
  const gate = new TerminalSubmission()
  const first = gate.begin('session', [{ text: 'hello' }])!
  gate.finish(first, false)
  const retry = gate.begin('session', [{ text: 'hello' }])!
  assert.equal(retry.requestId, first.requestId)
  gate.finish(retry, true)
  const intentional = gate.begin('session', [{ text: 'hello' }])!
  assert.notEqual(intentional.requestId, first.requestId)
})

test('edited message or different target is a separate submission', () => {
  const gate = new TerminalSubmission()
  const first = gate.begin('one', [{ text: 'hello' }])!
  gate.finish(first, false)
  const next = gate.begin('two', [{ text: 'hello' }])!
  assert.notEqual(next.requestId, first.requestId)
})

test('after an uncertain send the user can explicitly renew the identity', () => {
  const submission = new TerminalSubmission()
  const first = submission.begin('s', ['hi'])!
  submission.finish(first, false)
  submission.renew()
  const again = submission.begin('s', ['hi'])!
  assert.notEqual(again.requestId, first.requestId)
})
