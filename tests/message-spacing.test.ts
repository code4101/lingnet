import assert from 'node:assert/strict'
import test from 'node:test'

import { defaultMessageGap, normalizeMessageGap } from '../src/message-spacing.ts'

test('message gap defaults to readable spacing and keeps zero as an explicit preference', () => {
  assert.equal(normalizeMessageGap(null), defaultMessageGap)
  assert.equal(normalizeMessageGap(''), defaultMessageGap)
  assert.equal(normalizeMessageGap('0'), 0)
  assert.equal(normalizeMessageGap(-4), 0)
  assert.equal(normalizeMessageGap(40), 32)
  assert.equal(normalizeMessageGap('9.6'), 10)
})
