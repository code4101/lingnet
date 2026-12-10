import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SharedAgentFiles } from '../server/shared-agent-files.ts'

test('managed runners reuse original skill and memory files without sharing transcripts or account files', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-agent-files-'))
  const original = join(scratch.path, 'original')
  const codex = join(scratch.path, 'codex-runner')
  const claude = join(scratch.path, 'claude-runner')
  const put = async (root: string, key: string, text: string) => {
    const locations = key.split('/')
    const path = join(root, ...locations)
    await mkdir(join(root, ...locations.slice(0, -1)), { recursive: true })
    await writeFile(path, text, 'utf8')
  }
  const contents = (root: string, key: string) => readFile(join(root, ...key.split('/')), 'utf8')
  await put(original, '.codex/skills/original-skill/SKILL.md', 'original skill')
  await put(original, '.codex/memories/notes.md', 'original Codex memory')
  await put(original, '.codex/AGENTS.md', 'original Codex instructions')
  await put(original, '.codex/auth.json', 'original authorization stays here')
  await put(original, '.claude/skills/original-skill/SKILL.md', 'original Claude skill')
  await put(original, '.claude/projects/demo/memory/MEMORY.md', 'original Claude memory')
  await put(original, '.claude/projects/demo/session.jsonl', 'original transcript stays here')
  await put(original, '.claude/CLAUDE.md', 'original Claude instructions')
  await put(codex, 'auth.json', 'isolated Codex authorization')
  await put(claude, 'projects/demo/session.jsonl', 'isolated Claude transcript')
  const scope = new SharedAgentFiles(original)
  await Promise.all([scope.prepare('codex', codex), scope.prepare('codex', codex), scope.prepare('claude-code', claude)])
  assert.equal(await contents(codex, 'skills/original-skill/SKILL.md'), 'original skill')
  assert.equal(await contents(codex, 'memories/notes.md'), 'original Codex memory')
  assert.equal(await contents(codex, 'AGENTS.md'), 'original Codex instructions')
  assert.equal(await contents(codex, 'auth.json'), 'isolated Codex authorization')
  assert.equal(await contents(claude, 'skills/original-skill/SKILL.md'), 'original Claude skill')
  assert.equal(await contents(claude, 'projects/demo/memory/MEMORY.md'), 'original Claude memory')
  assert.equal(await contents(claude, 'projects/demo/session.jsonl'), 'isolated Claude transcript')
  assert.equal(await contents(claude, 'CLAUDE.md'), 'original Claude instructions')
  await assert.rejects(stat(join(claude, 'settings.json')), { code: 'ENOENT' })

  await put(original, '.codex/skills/original-skill/SKILL.md', 'edited from the original panel')
  assert.equal(await contents(codex, 'skills/original-skill/SKILL.md'), 'edited from the original panel')
  await put(original, '.codex/AGENTS.md', 'updated original instructions')
  await scope.prepare('codex', codex)
  assert.equal(await contents(codex, 'AGENTS.md'), 'updated original instructions')
  await put(codex, 'AGENTS.md', 'separate runner override')
  await put(original, '.codex/AGENTS.md', 'new original instructions')
  await scope.prepare('codex', codex)
  assert.equal(await contents(codex, 'AGENTS.md'), 'separate runner override')
})
