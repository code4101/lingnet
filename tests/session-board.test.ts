import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Repository } from '../server/repository.ts'
import { boardRevision, SessionBoards } from '../server/session-board.ts'
import { databaseName } from '../server/storage-snapshot.ts'

function workspace(scratch: string) {
  const repo = new Repository(join(scratch, databaseName('demo')))
  const target = { ai: 'codex', id: 'board-session' } as const
  repo.submit('board-first', { draft: { ...target, folder: 'default', parent: null } }, '画板', [])
  return { repo, target, cwd: join(scratch, 'work') }
}

test('a board stays completely out of the run context until it is enabled', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-board-'))
  const { repo, target, cwd } = workspace(scratch.path)
  try {
    const boards = new SessionBoards(repo.db)
    assert.equal(boards.configured(target), false)
    assert.equal(boards.instructions(target, cwd), undefined)
    const before = await boards.state(target, cwd)
    assert.deepEqual({ configured: before.configured, enabled: before.enabled, content: before.content, revision: before.revision },
      { configured: false, enabled: false, content: '', revision: boardRevision('') })

    const enabled = await boards.configure(target, cwd, true)
    assert.equal(enabled.enabled, true)
    assert.equal(readFileSync(enabled.path, 'utf8'), '')
    const skill = boards.instructions(target, cwd)
    assert.ok(skill)
    assert.match(skill, /画板/)
    assert.ok(skill.includes(enabled.path))

    await boards.configure(target, cwd, false)
    assert.equal(boards.instructions(target, cwd), undefined)
    assert.equal((await boards.state(target, cwd)).enabled, false)
  } finally {
    repo.close()
    scratch.remove()
  }
})

test('board saves use revisions so AI edits and user drafts do not silently overwrite each other', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-board-save-'))
  const { repo, target, cwd } = workspace(scratch.path)
  try {
    const boards = new SessionBoards(repo.db)
    const enabled = await boards.configure(target, cwd, true)
    const first = await boards.save(target, cwd, '# 方案一', boardRevision(''))
    assert.equal(first.conflict, false)
    assert.equal(first.revision, boardRevision('# 方案一'))

    // AI 已经改了文件，用户仍拿着旧 revision 保存时必须拿到冲突而不是覆盖。
    writeFileSync(enabled.path, '# AI 改过的架构')
    const stale = await boards.save(target, cwd, '# 用户草稿', first.revision)
    assert.ok(stale.conflict)
    assert.equal(stale.content, '# AI 改过的架构')
    assert.equal(stale.revision, boardRevision('# AI 改过的架构'))

    const merged = await boards.save(target, cwd, '# 合并结果', stale.revision)
    assert.equal(merged.conflict, false)
    assert.equal(readFileSync(enabled.path, 'utf8'), '# 合并结果')

    // 明确覆盖用于用户确认保留自己的版本。
    const forced = await boards.save(target, cwd, '# 用户覆盖', boardRevision('不同'), true)
    assert.equal(forced.conflict, false)
    assert.equal(readFileSync(enabled.path, 'utf8'), '# 用户覆盖')

    // 轮询只读到新 revision，不修改文件。
    writeFileSync(enabled.path, '# AI 再次更新')
    const state = await boards.state(target, cwd)
    assert.equal(state.content, '# AI 再次更新')
    assert.equal(state.revision, boardRevision('# AI 再次更新'))
    assert.equal(state.enabled, true)
  } finally {
    repo.close()
    scratch.remove()
  }
})

test('board files refuse oversized content and directory links that escape the working directory', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-board-guard-'))
  const { repo, target, cwd } = workspace(scratch.path)
  try {
    const boards = new SessionBoards(repo.db)
    mkdirSync(cwd, { recursive: true })
    const outside = join(scratch.path, 'outside')
    mkdirSync(join(outside, 'boards'), { recursive: true })
    mkdirSync(join(cwd, '.lingnet'), { recursive: true })
    symlinkSync(join(outside, 'boards'), join(cwd, '.lingnet', 'boards'), 'junction')
    await assert.rejects(boards.configure(target, cwd, true), { status: 404 })
    await assert.rejects(boards.state(target, cwd), { status: 404 })

    const clean = join(scratch.path, 'clean')
    const enabled = await boards.configure(target, clean, true)
    assert.ok(enabled.path.startsWith(clean))
    await assert.rejects(boards.save(target, clean, 'x'.repeat(512 * 1024 + 1), boardRevision('')), { status: 413 })
  } finally {
    repo.close()
    scratch.remove()
  }
})
