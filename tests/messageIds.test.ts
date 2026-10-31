import assert from 'node:assert/strict'
import test from 'node:test'
import { adoptMessageIds } from '../lingnet/web/chat/messageIds.ts'

test('live items adopt ids from history by content, from the end', () => {
  const items: any[] = [
    { key: 'i0', kind: 'user', text: '旧问题', mid: 'u0' },
    { key: 'i1', kind: 'text', text: '旧回答', mid: 'a0' },
    { key: 'i2', kind: 'user', text: '新问题\n📎 a.png' },
    { key: 'i3', kind: 'tool', id: 't', name: 'Bash', input: {} },
    { key: 'i4', kind: 'text', text: '中间说明' },
    { key: 'i5', kind: 'text', text: '最终回答' },
  ]
  const history: any[] = [
    { kind: 'user', text: '旧问题', mid: 'u0' }, { kind: 'text', text: '旧回答', mid: 'a0' },
    { kind: 'user', text: '新问题\n\n附件（已保存在本机）：\n- /x/a.png', mid: 'u1' },
    { kind: 'tool', id: 't', name: 'Bash', input: {} },
    { kind: 'text', text: '中间说明', mid: 'a1' }, { kind: 'text', text: '最终回答', mid: 'a2' },
  ]
  adoptMessageIds(items, history)
  assert.deepEqual(items.map(i => i.mid), ['u0', 'a0', 'u1', undefined, 'a1', 'a2'])
})

test('mismatched text stops adoption instead of binding the wrong message', () => {
  const items: any[] = [{ key: 'i0', kind: 'user', text: '问' }, { key: 'i1', kind: 'text', text: '还没写完的回答' }]
  const history: any[] = [{ kind: 'user', text: '问', mid: 'u1' }, { kind: 'text', text: '别的回答', mid: 'a9' }]
  adoptMessageIds(items, history)
  assert.deepEqual(items.map(i => i.mid), [undefined, undefined])
})

test('ids already on screen are never reused', () => {
  const items: any[] = [{ key: 'i0', kind: 'text', text: '好', mid: 'a1' }, { key: 'i1', kind: 'text', text: '好' }]
  adoptMessageIds(items, [{ kind: 'text', text: '好', mid: 'a1' }] as any)
  assert.equal(items[1].mid, undefined)
})
