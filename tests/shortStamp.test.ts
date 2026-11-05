import assert from 'node:assert/strict'
import test from 'node:test'
import { shortStamp } from '../lingnet/web/chat/time.ts'

const at = (y: number, mo: number, d: number, h = 9, m = 5) => new Date(y, mo - 1, d, h, m).getTime()
const now = new Date(2026, 10, 5, 20, 0) // 2026-11-05 周四

test('today shows hour:minute, last 6 days the weekday, older the date', () => {
  assert.equal(shortStamp(at(2026, 11, 5), now), '09:05')
  assert.equal(shortStamp(at(2026, 11, 4, 21, 44), now), '周三21:44')
  assert.equal(shortStamp(at(2026, 10, 30, 0, 1), now), '周五00:01') // 往前第 6 天
  assert.equal(shortStamp(at(2026, 10, 29, 23, 59), now), '10/29') // 第 7 天：星期四会和今天重名，写日期
  assert.equal(shortStamp(at(2025, 12, 31), now), '25/12/31')
  assert.equal(shortStamp(0, now), '')
})
