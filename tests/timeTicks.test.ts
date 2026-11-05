import assert from 'node:assert/strict'
import test from 'node:test'
import { timeTicks } from '../lingnet/web/chat/timeTicks.ts'

const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime()

test('day boundary ticks at the first message of the new day', () => {
  const ticks = timeTicks([{ y: 0, ts: at(3, 22) }, { y: 100, ts: at(4, 9) }, { y: 200, ts: at(5, 1) }], 400, at(5, 12))
  assert.deepEqual(ticks.filter(t => t.day).map(t => [t.y, t.label]), [[100, '11月4日 周三'], [200, '11月5日 周四']])
})

test('hour ticks when space allows, coarser steps or none when crowded', () => {
  const anchors = Array.from({ length: 12 }, (_, i) => ({ y: i * 50, ts: at(4, 8 + i, 30) }))
  const roomy = timeTicks(anchors, 600)
  assert.equal(roomy.length, 11)
  assert.equal(roomy[0]!.label, '09:00')
  const tight = timeTicks(anchors, 120)
  assert.ok(tight.length > 0 && tight.length < 11)
  assert.deepEqual(tight.map(t => t.label), ['10:00', '12:00', '14:00', '16:00', '18:00'])
  assert.equal(timeTicks(anchors, 20).length, 0)
})
