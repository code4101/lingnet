import assert from 'node:assert/strict'
import test from 'node:test'
import { TerminalReadGate } from '../lingnet/web/terminalReadGate.ts'

test('polling and send refresh cannot append the same cursor concurrently', async () => {
  const gate = new TerminalReadGate()
  const rows: string[] = []
  let resolve!: (items: string[]) => void
  const response = new Promise<string[]>(done => { resolve = done })
  let calls = 0
  async function pull() {
    const ticket = gate.begin('session')
    if (!ticket) return
    calls++
    try {
      const page = await response
      if (gate.isCurrent(ticket, 'session')) rows.push(...page)
    } finally { gate.finish(ticket) }
  }
  const first = pull()
  await Promise.all([pull(), pull(), pull()])
  resolve(['提问', '图片'])
  await first
  assert.equal(calls, 1)
  assert.deepEqual(rows, ['提问', '图片'])
})

test('late response after A to B to A never appends again', () => {
  const gate = new TerminalReadGate()
  const oldA = gate.begin('A')!
  gate.begin('B')
  const newA = gate.begin('A')!
  assert.equal(gate.isCurrent(oldA, 'A'), false)
  assert.equal(gate.finish(oldA), false)
  assert.equal(gate.isCurrent(newA, 'A'), true)
})

test('new draft invalidates outstanding history loads', () => {
  const gate = new TerminalReadGate()
  const old = gate.begin('A')!
  const version = gate.generation
  gate.reset()
  assert.notEqual(gate.generation, version)
  assert.equal(gate.isCurrent(old, 'A'), false)
})
