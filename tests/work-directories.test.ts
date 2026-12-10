import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { afterFailure, initialAttempt } from '../server/native-recovery.ts'
import { Repository } from '../server/repository.ts'
import { WorkDirectories, WorkDirectoryUnavailable } from '../server/work-directories.ts'
import { listening } from './peer-fixture.ts'

test('workspace browsing lists directories in configured roots and pins only real descendants', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lingnet-browse-')))
  const projects = join(root, 'projects')
  const outside = join(root, 'projects-other')
  const nested = join(projects, '项目 Alpha')
  const link = join(projects, 'redirected')
  const note = join(projects, 'not-a-directory.txt')
  try {
    for (const path of [projects, outside, nested]) mkdirSync(path)
    symlinkSync(outside, link, 'junction')
    writeFileSync(note, 'private file')
    const directories = new WorkDirectories(root, { LINGNET_WORKDIR: root, LINGNET_WORKDIR_ROOTS: JSON.stringify([projects]),
      LINGNET_PEER_WORKDIR: outside })
    const listing = await directories.browse(projects, '')
    assert.equal(listing.parent, null)
    assert.deepEqual(listing.directories, [{ name: '项目 Alpha', path: nested }])
    assert.deepEqual((await directories.browse(projects, 'ALPHA')).directories, listing.directories)
    assert.deepEqual((await directories.browse(projects, 'absent')).directories, [])
    assert.deepEqual((await directories.browse(nested, '')).breadcrumbs.map(entry => entry.path), [projects, nested])
    assert.equal((await directories.browse(nested, '')).parent, projects)
    assert.equal(directories.resolveChoice(nested), nested)
    assert.equal(directories.forRun(nested), nested)
    assert.throws(() => directories.forRun(outside), WorkDirectoryUnavailable)
    assert.equal(directories.forRun(outside, true), outside)
    assert.throws(() => directories.forRun(link, true), WorkDirectoryUnavailable)
    for (const path of [root, outside, link, note, join(projects, 'unknown'), 'relative']) {
      await assert.rejects(directories.browse(path, ''), WorkDirectoryUnavailable)
      if (path !== root) assert.equal(directories.resolveChoice(path), undefined)
    }
    rmdirSync(nested)
    symlinkSync(outside, nested, 'junction')
    assert.throws(() => directories.forRun(nested), WorkDirectoryUnavailable)
  } finally {
    for (const path of [link, nested, note, projects, outside, root]) {
      try { rmdirSync(path) } catch { try { unlinkSync(path) } catch (error: any) { if (error.code !== 'ENOENT') throw error } }
    }
  }
})

test('project discovery returns canonical Git projects, skips worktrees and never exposes unshared locations', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lingnet-projects-')))
  const shared = join(root, 'shared')
  const scan = join(shared, 'projects')
  const outside = join(root, 'private')
  const alpha = join(scan, 'Alpha')
  const beta = join(scan, 'beta')
  const worktree = join(scan, 'worktree')
  const nested = join(worktree, 'nested')
  const alphaAlias = join(scan, 'alias')
  const outsideAlias = join(scan, 'private-link')
  const folders = [shared, scan, outside, alpha, beta, worktree, nested, join(alpha, '.git'), join(beta, '.git'),
    join(nested, '.git'), join(outside, '.git')]
  const worktreeFile = join(worktree, '.git')
  try {
    for (const path of folders) mkdirSync(path)
    writeFileSync(worktreeFile, 'gitdir: elsewhere')
    for (const [target, alias] of [[alpha, alphaAlias], [outside, outsideAlias]]) symlinkSync(target!, alias!, 'junction')
    const directories = new WorkDirectories(root, { LINGNET_WORKDIR: root, LINGNET_WORKDIR_ROOTS: JSON.stringify([shared]),
      LINGNET_PROJECT_ROOTS: JSON.stringify([scan, outside, join(shared, 'missing'), scan]) })
    const pending = directories.projects()
    assert.equal(directories.projects(), pending)
    assert.deepEqual(await pending, [alpha, beta])
    rmdirSync(join(beta, '.git'))
    assert.deepEqual(await directories.projects(), [alpha])
    assert.equal(directories.forRun(alpha), alpha)
    assert.throws(() => directories.forRun(alphaAlias), WorkDirectoryUnavailable)
  } finally {
    for (const path of [alphaAlias, outsideAlias, worktreeFile, ...folders.reverse(), root]) {
      try { rmdirSync(path) } catch { try { unlinkSync(path) } catch (error: any) { if (error.code !== 'ENOENT') throw error } }
    }
  }
})

const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT
const legacyPython = process.env.LINGNET_TEST_LEGACY_PYTHON

test('project discovery agrees with the real legacy API inside shared roots', {
  skip: !legacyRoot || !legacyPython, timeout: 20_000,
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lingnet-legacy-projects-')))
  const project = join(root, '项目')
  const alias = join(root, 'alias')
  const worktree = join(root, 'worktree')
  const python = spawn(legacyPython!, ['tests/peer-legacy-fixture.py', 'serve'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacyRoot, PYTHONUTF8: '1', LINGNET_FIXTURE_ADMIN_TOKEN: 'lna_projects-fixture' },
  })
  const exited = once(python, 'close')
  try {
    mkdirSync(project)
    mkdirSync(join(project, '.git'))
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere')
    symlinkSync(project, alias, 'junction')
    const prefix = await listening(python) + '/api/lingnet/admin'
    const headers = { Authorization: 'Bearer lna_projects-fixture', 'Content-Type': 'application/json' }
    const configure = await fetch(prefix + '/node', { method: 'PUT', headers, body: JSON.stringify({ project_roots: [root] }) })
    assert.equal(configure.status, 200, await configure.text())
    const lookup = await fetch(prefix + '/directories/projects', { headers })
    assert.equal(lookup.status, 200)
    const legacy = await lookup.json()
    assert.deepEqual(legacy, { paths: [project] })
    const directories = new WorkDirectories(root, { LINGNET_WORKDIR: root, LINGNET_WORKDIR_ROOTS: JSON.stringify([root]) })
    assert.deepEqual({ paths: await directories.projects() }, legacy)
  } finally {
    python.stdin.end()
    await exited
    for (const path of [alias, join(worktree, '.git'), worktree, join(project, '.git'), project, root]) {
      try { rmdirSync(path) } catch { try { unlinkSync(path) } catch (error: any) { if (error.code !== 'ENOENT') throw error } }
    }
  }
})

test('draft overrides and folder defaults pin a session directory before dispatch and survive restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-directories-'))
  const database = join(root, 'native.sqlite')
  const alpha = join(root, 'alpha'), beta = join(root, 'beta'), fallback = join(root, 'workspace')
  const settings = { allowed: [], defaultCwd: fallback, resolveCwd: (value: string) => [alpha, beta, fallback].find(path => path === value) }
  const first = { ai: 'codex', id: 'first' } as const
  const second = { ai: 'codex', id: 'other' } as const
  let repo = new Repository(database, false, false, true)
  try {
    const folder = repo.createFolder('Project', 'codex', undefined, undefined, alpha)
    const draft = { draft: { ...first, folder: folder.id, parent: null } }
    assert.throws(() => repo.submit('bad', draft, 'bad', [], undefined, { ...settings, requestedCwd: root }), /可用的工作目录/)
    assert.equal(repo.submit('first', draft, 'hello', [], undefined, settings).cwd, alpha)
    assert.equal(repo.submit('other', { draft: { ...second, folder: folder.id, parent: null } }, 'other', [], undefined,
      { ...settings, requestedCwd: beta }).cwd, beta)
    repo.updateFolder(folder.id, folder.name, undefined, undefined, null)
    assert.throws(() => repo.submit('changed', { session: first }, 'change', [], undefined, { ...settings, requestedCwd: beta }), /发件箱清空/)
    assert.throws(() => repo.submit('changed', draft, 'change', [], undefined, { ...settings, requestedCwd: beta }), /另一工作目录/)
    assert.equal(repo.submit('first', draft, 'hello', [], undefined, settings).cwd, alpha)
    repo.close()
    repo = new Repository(database, false, false, true)
    const work = repo.claim()!
    assert.equal(work.target.id, first.id)
    assert.equal(repo.pinWorkingDirectory(first, fallback), alpha)
    assert.equal(repo.conversation(second).session.cwd, beta)
    repo.settle(first, work.item.id, { text: 'done', model: 'fixture' })
    assert.equal(repo.submit('now-changed', { session: first }, 'change', [], undefined,
      { ...settings, requestedCwd: beta }).cwd, beta)
    assert.equal(repo.pinWorkingDirectory(first, fallback), beta)
  } finally {
    repo.close()
    unlinkSync(database)
    rmdirSync(root)
  }
})

test('a missing or redirected workspace does not switch directory, burn retries, or prevent startup', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lingnet-dirs-')))
  const project = join(root, 'project')
  const env = { LINGNET_WORKDIR: root, LINGNET_WORKDIRS: JSON.stringify([project]) }
  try {
    const directories = new WorkDirectories(root, env)
    const unavailableDefault = new WorkDirectories(root, { ...env, LINGNET_WORKDIR: project })
    assert.throws(() => unavailableDefault.forRun(), WorkDirectoryUnavailable)
    assert.equal(directories.resolveChoice(join(root, 'unknown')), undefined)
    assert.throws(() => directories.forRun(project), WorkDirectoryUnavailable)
    symlinkSync(root, project, 'junction')
    try { assert.throws(() => directories.forRun(project), WorkDirectoryUnavailable) }
    finally { if (process.platform === 'win32') rmdirSync(project); else unlinkSync(project) }
    mkdirSync(project)
    try { assert.equal(directories.forRun(project), project) } finally { rmdirSync(project) }
    assert.throws(() => new WorkDirectories(root, { ...env, LINGNET_WORKDIRS: '["relative"]' }), /绝对路径/)
    const before = { ...initialAttempt({ nativeId: 'existing-thread', priorUsage: { input: 50 } }), accepted: true, retries: 3 }
    const after = afterFailure(before, new WorkDirectoryUnavailable().message, 10, 100, 3)
    assert.deepEqual(after, { ...before, dueAt: 300_010, modelBlocked: undefined })
  } finally { rmdirSync(root) }
})
