import assert from 'node:assert/strict'
import test from 'node:test'
import { combinationTransfer, combinationTransferFormat, readCombinationTransfer } from '../server/combination-transfer.ts'

test('导出文件带回本机搭配，并可原样读回', () => {
  const policies = { codex: { model: 'fixture-fast', routes: { 'fixture-fast': ['default', 'backup'] } } }
  const document = combinationTransfer(policies, '2026-01-01T00:00:00.000Z')
  assert.equal(document.format, combinationTransferFormat)
  assert.equal(document.exportedAt, '2026-01-01T00:00:00.000Z')
  assert.deepEqual(readCombinationTransfer(document), policies)
  assert.deepEqual(readCombinationTransfer(JSON.parse(JSON.stringify(document))), policies)
})

test('拒绝未知格式、未知运行器和无效路由', () => {
  assert.throws(() => readCombinationTransfer({ format: 'other', policies: {} }), /格式不受支持/)
  assert.throws(() => readCombinationTransfer({ format: combinationTransferFormat, policies: { other: {} } }), /未知运行器/)
  assert.throws(() => readCombinationTransfer({
    format: combinationTransferFormat, policies: { codex: { model: 'missing', routes: {} } },
  }), /Codex/)
  assert.throws(() => readCombinationTransfer({
    format: combinationTransferFormat, policies: { codex: { model: 'fast', routes: { fast: ['Bad Id'] } } },
  }), /Codex/)
})
