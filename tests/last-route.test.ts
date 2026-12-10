import assert from 'node:assert/strict'
import test from 'node:test'
import { readLastRoute, rememberLastRoute, restoreLastRoute } from '../src/last-route.ts'

class MemoryStorage implements Storage {
  private values = new Map<string, string>()
  get length() { return this.values.size }
  clear() { this.values.clear() }
  getItem(key: string) { return this.values.get(key) ?? null }
  key(index: number) { return [...this.values.keys()][index] ?? null }
  removeItem(key: string) { this.values.delete(key) }
  setItem(key: string, value: string) { this.values.set(key, value) }
}

test('the default workspace restores the last opened session', () => {
  const storage = new MemoryStorage()
  rememberLastRoute('#sessions/codex/workbench', storage)
  assert.equal(readLastRoute(storage), '#sessions/codex/workbench')
  assert.equal(restoreLastRoute('#sessions', storage), '#sessions/codex/workbench')
  assert.equal(restoreLastRoute('', storage), '#sessions/codex/workbench')
})

test('an explicit deep link wins over the remembered route', () => {
  const storage = new MemoryStorage()
  rememberLastRoute('#sessions/codex/workbench', storage)
  assert.equal(restoreLastRoute('#sessions/claude-code/other', storage), '#sessions/claude-code/other')
})

test('returning to the workspace home clears the remembered route', () => {
  const storage = new MemoryStorage()
  rememberLastRoute('#sessions/codex/workbench', storage)
  rememberLastRoute('#sessions', storage)
  assert.equal(readLastRoute(storage), '')
  assert.equal(restoreLastRoute('#sessions', storage), '#sessions')
})

test('malformed or unrelated hashes are ignored', () => {
  const storage = new MemoryStorage()
  rememberLastRoute('#settings/account', storage)
  rememberLastRoute('#sessions/codex/' + 'x'.repeat(600), storage)
  assert.equal(readLastRoute(storage), '')
})
