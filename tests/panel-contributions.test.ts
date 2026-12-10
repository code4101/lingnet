import assert from 'node:assert/strict'
import test from 'node:test'
import { overlayPanels } from '../src/panel-contributions.ts'

type Panel = string | null | false | undefined

test('panel contributions add tools without touching existing panels', () => {
  const base: Partial<Record<string, Panel>> = { web: 'session list', board: 'board' }
  assert.deepEqual(overlayPanels(base, { goal: 'goal', board: 'other board' }), {
    web: 'session list', board: 'other board', goal: 'goal',
  })
})

test('unavailable tools are omitted instead of overwriting assembled panels', () => {
  const base: Partial<Record<string, Panel>> = { goal: 'goal', excerpts: 'excerpts' }
  assert.deepEqual(overlayPanels(base, { goal: undefined, excerpts: undefined, board: false }), base)
  assert.equal('board' in overlayPanels({}, { board: false }), false)
})

test('rendered empty content is still a contribution', () => {
  // null 是合法的 React 内容；只有 undefined/false 表示工具当前不可用。
  assert.deepEqual(overlayPanels({}, { board: null, memos: '' }), { board: null, memos: '' })
})
