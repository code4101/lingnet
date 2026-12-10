import test from 'node:test'
import { codexTakeoverFixtureAvailable, runCodexTakeoverFixture, verifyCodexEvidenceMatching } from './legacy-codex-takeover-fixture.ts'

test('native evidence rejects another task, subagent, and stale native timestamp', verifyCodexEvidenceMatching)
test('real Codex checkpoint migration resumes accepted input and preserves a saved final', {
  skip: !codexTakeoverFixtureAvailable, timeout: 65_000,
}, () => runCodexTakeoverFixture())
