import assert from 'node:assert/strict'
import test from 'node:test'
import { TerminalSessionCache } from '../lingnet/web/terminalSessionCache.ts'

test('restores message cursor and viewport immediately for background incremental refresh', () => {
  const cache = new TerminalSessionCache<{ items: string[]; offset: number; scrollTop: number }>()
  const snapshot = { items: ['消息一', '消息二'], offset: 456, scrollTop: 120 }
  cache.set('A', snapshot)
  cache.set('B', { items: ['另一会话'], offset: 12, scrollTop: 0 })
  const restored = cache.get('A')!
  assert.equal(restored, snapshot)
  assert.equal(restored.offset, 456)
  assert.equal(restored.scrollTop, 120)
})

test('LRU stays bounded and evicts memory only', () => {
  const cache = new TerminalSessionCache<number>(2, 10)
  cache.set('A', 1, 4)
  cache.set('B', 2, 4)
  cache.get('A')
  cache.set('C', 3, 4)
  assert.equal(cache.get('B'), undefined)
  assert.equal(cache.get('A'), 1)
  assert.equal(cache.get('C'), 3)
  cache.set('huge', 4, 100)
  assert.equal(cache.get('huge'), undefined)
})

test('deleted session cannot restore a stale cached view', () => {
  const cache = new TerminalSessionCache<number>()
  cache.set('A', 1, 4)
  cache.delete('A')
  assert.equal(cache.get('A'), undefined)
})
