import assert from 'node:assert/strict'
import test from 'node:test'
import { ComposerDraft } from '../lingnet/web/chat/composerDraft.ts'

function fixture() {
  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) } }
  return { draft: new ComposerDraft(storage), storage }
}

test('a delayed send response never clears text edited while waiting', () => {
  const { draft } = fixture()
  draft.activate('cc', null)
  draft.update('第一条')
  const sending = draft.snapshot()
  draft.update('下一条，手机上继续写的文字')
  assert.equal(draft.acknowledge(sending), false)
  assert.equal(draft.text, '下一条，手机上继续写的文字')
})

test('failed send and page reload preserve the exact unsent text', () => {
  const { draft, storage } = fixture()
  draft.activate('cc', null)
  draft.update('  第一行\n第二行\n')
  draft.snapshot() // 请求失败，不确认
  const reloaded = new ComposerDraft(storage)
  assert.equal(reloaded.activate('cc', null), '  第一行\n第二行\n')
  assert.equal(reloaded.acknowledge(reloaded.snapshot()), true)
  assert.equal(new ComposerDraft(storage).activate('cc', null), '')
})

test('new session ID migrates a newer draft without making the old send its owner', () => {
  const { draft, storage } = fixture()
  draft.activate('cc', null)
  draft.update('第一条')
  const sending = draft.snapshot()
  draft.update('下一条')
  draft.move('cc', 'created-id')
  assert.equal(draft.acknowledge(sending), false)
  assert.equal(new ComposerDraft(storage).activate('cc', 'created-id'), '下一条')
  assert.equal(new ComposerDraft(storage).activate('cc', null), '')
})

test('switching A to B to A invalidates the original send response', () => {
  const { draft } = fixture()
  draft.activate('cc', 'a')
  draft.update('保留的草稿')
  const sending = draft.snapshot()
  draft.activate('cc', 'b')
  draft.update('B 的草稿')
  assert.equal(draft.activate('cc', 'a'), '保留的草稿')
  assert.equal(draft.acknowledge(sending), false)
})

test('storage being unavailable does not interrupt sending', () => {
  const fail = () => { throw new Error('storage disabled') }
  const draft = new ComposerDraft({ getItem: fail, setItem: fail, removeItem: fail })
  draft.activate('cc', null)
  draft.update('hello')
  draft.move('cc', 'id')
  assert.equal(draft.acknowledge(draft.snapshot()), true)
})

test('a relayed session takes over the unsent draft of the session it replaces', () => {
  const { draft, storage } = fixture()
  draft.activate('terminal', 'old')
  draft.update('写了一半的新消息')
  assert.equal(draft.activate('terminal', 'new'), '')
  assert.equal(draft.inherit('terminal', ['old']), 'old')
  assert.equal(draft.text, '写了一半的新消息')
  assert.equal(storage.getItem('lingnet:chat:terminal:draft:new'), '写了一半的新消息')
  assert.equal(storage.getItem('lingnet:chat:terminal:draft:old'), null)
  draft.activate('terminal', 'newer')
  draft.update('新会话自己写的')
  assert.equal(draft.inherit('terminal', ['new']), '') // 新会话已有草稿：不覆盖
  assert.equal(draft.text, '新会话自己写的')
})

test('uploaded attachments are saved per session and follow move / inherit', () => {
  const store = new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) }, removeItem: (k: string) => { store.delete(k) } }
  const img = { path: '/u/a.png', name: 'a.png', size: 1, media_type: 'image/png', kind: 'image' as const }
  const draft = new ComposerDraft(storage)
  draft.activate('cc', 'old')
  draft.setFiles([img])
  // 刷新后（新实例）照样取回；另一个会话没有
  const reloaded = new ComposerDraft(storage)
  reloaded.activate('cc', 'old')
  assert.deepEqual(reloaded.files, [img])
  const other = new ComposerDraft(storage)
  other.activate('cc', 'x')
  assert.deepEqual(other.files, [])
  // 新会话分到 id：附件跟着搬
  const fresh = new ComposerDraft(storage)
  fresh.activate('cc', null)
  fresh.setFiles([img])
  fresh.move('cc', 'sid')
  assert.equal(store.has('lingnet:chat:cc:draft-files:new'), false)
  assert.equal(store.get('lingnet:chat:cc:draft-files:sid'), JSON.stringify([img]))
  // 接替：只有附件、没有文字的草稿也带过来
  const next = new ComposerDraft(storage)
  next.activate('cc', 'new2')
  assert.equal(next.inherit('cc', ['old']), 'old')
  assert.deepEqual(next.files, [img])
  assert.equal(store.has('lingnet:chat:cc:draft-files:old'), false)
  // 清空就删键
  next.setFiles([])
  assert.equal(store.has('lingnet:chat:cc:draft-files:new2'), false)
})
