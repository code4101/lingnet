import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

export async function serveCatalog(args) {
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://'])
  assert.equal(process.env.MODEL_TEST_UNSCOPED, undefined)
  const mode = process.env.CATALOG_TEST_MODE
  const row = (model, efforts, preferred, hidden = false) => ({
    model, hidden, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
    defaultReasoningEffort: preferred,
  })
  const send = message => process.stdout.write(JSON.stringify(message) + '\n')
  let initialized = false
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line)
    if (method === 'initialize') {
      assert.equal(params.clientInfo.name, 'lingnet')
      if (mode !== 'hang') send({ id, result: {} })
    } else if (method === 'initialized') initialized = true
    else if (method === 'model/list') {
      assert.ok(initialized)
      assert.equal(params.includeHidden, false)
      send({ method: 'notice', params: {} })
      if (params.cursor === undefined) {
        send({ id, result: { data: [row('fixture-fast', ['low', 'high'], 'high'),
          row('unconfigured', ['medium'], 'medium'), row('fixture-hidden', ['high'], 'high', true)], nextCursor: 'next-page' } })
      } else {
        assert.equal(params.cursor, 'next-page')
        if (mode === 'fail-second') send({ id, error: { code: -32600, message: 'private fixture credential' } })
        else send({ id, result: { data: [row('fixture-retired', ['medium'], 'medium')],
          nextCursor: mode === 'repeat-cursor' ? 'next-page' : null } })
      }
    } else assert.fail(`Unexpected discovery method: ${method}`)
  }
}

if (import.meta.main) await serveCatalog(process.argv.slice(2))
