import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { matchHostedCheckpointEvidence } from '../server/legacy-hosted-checkpoints.ts'
import { readLegacyOutbox } from '../server/legacy-outbox.ts'
import type { LegacyCheckpoint } from '../src/domain.ts'

const nativeId = '00000000-0000-4000-8000-000000000001'
const startedAt = new Date(2026, 10, 26, 9, 10, 20, 123).getTime()
const receivedAt = startedAt + 65_000
const resumedAt = startedAt + 180_000
const nextResumeAt = startedAt + 300_000
const checkpoint: LegacyCheckpoint = { runId: 'original', nativeId, status: 'running', startedAt,
  prompt: '原始任务\n第二行', outboxId: 'original-outbox', delivered: true, recoveryDelivered: false,
  pendingHandoff: false, retryOriginal: false, resumeRequested: false, awaitingEvidence: false, handoffs: 0, options: {} }
const final = '旧版续跑后已经答复'
const pending = { nativeId }
const completed = { nativeId, final }

function legacyResume(attempt: number, start: number) {
  const when = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(start)
  return '【灵网自动续跑·第 ' + attempt + ' 次】上一轮（' + when + ' 开始）' +
    '执行到一半时，灵网或宿主重启（如改代码触发的热重载）把它意外中断了，不是你主动停止。' +
    '请先核对现场状态（文件改动、进程、租约、做到哪一步），再从中断处继续完成原任务；原任务已经做完就说明结论。'
}

const resume = legacyResume(1, startedAt)
const resumeAgain = legacyResume(2, resumedAt)

function codexTurn(id: string, timestamp: number, text: string, status = 'interrupted', answer?: string) {
  return { id, startedAt: Math.floor(timestamp / 1000), status,
    items: [{ type: 'userMessage', content: [{ type: 'text', text }] },
      ...(answer === undefined ? [] : [{ type: 'agentMessage', phase: 'final_answer', text: answer }])] }
}

type RecordFields = Record<string, unknown>
function claudeRecord(index: number, parent: RecordFields | null, fields: RecordFields) {
  return { sessionId: nativeId, uuid: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
    parentUuid: parent?.uuid ?? null, ...fields }
}

function claudeUser(index: number, parent: RecordFields | null, timestamp: number, content: unknown) {
  return claudeRecord(index, parent, { type: 'user', timestamp: new Date(timestamp).toISOString(),
    message: { role: 'user', content } })
}

function claudeAnswer(index: number, parent: RecordFields, text: string, stop: string | null = 'end_turn') {
  return claudeRecord(index, parent, { type: 'assistant',
    message: { role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] } })
}

const codex = (...turns: RecordFields[]) => ({ id: nativeId, source: 'appServer', turns })
const claude = (...records: RecordFields[]) => Buffer.from(records.map(record => JSON.stringify(record) + '\n').join(''))
const match = (native: Buffer | RecordFields) => matchHostedCheckpointEvidence(checkpoint, native)

const imageFiles = [Buffer.from('first image payload'), Buffer.from('second image payload')]
const witnesses = imageFiles.map((bytes, index) => ({
  path: `C:/uploads/photo-${index}.png`, mime: 'image/png', size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
}))
const note = checkpoint.prompt + '\n\n附件（已保存在本机）：\n- C:/uploads/report.txt（report.txt，42 字节）'
const noteBlock = { type: 'text', text: note }
const codexImages = witnesses.map(({ path }) => ({ type: 'localImage', path }))
const claudeImages = witnesses.map(({ mime }, index) => ({ type: 'image',
  source: { type: 'base64', media_type: mime, data: imageFiles[index]!.toString('base64') } }))

test('Codex matches ordered local paths or verified inline images on the original request only', () => {
  const first = (content: unknown[]) => ({ ...codexTurn('first', receivedAt, note),
    items: [{ type: 'userMessage', content }] })
  const restart = codexTurn('restart', resumedAt, resume, 'completed', final)
  const matchImage = (...turns: RecordFields[]) => matchHostedCheckpointEvidence(checkpoint, codex(...turns), note, witnesses)
  assert.deepEqual(matchImage(first([noteBlock, ...codexImages]), restart), completed)
  assert.deepEqual(matchImage(first([...codexImages, noteBlock])), pending)
  assert.equal(matchImage(first([noteBlock, ...codexImages.slice().reverse()]), restart), undefined)
  assert.equal(matchImage(first([noteBlock, codexImages[0]]), restart), undefined)
  assert.equal(matchImage(first([noteBlock, ...codexImages]), { ...restart, items: first([noteBlock, ...codexImages]).items }), undefined)
  const inline = claudeImages.map(({ source }) => ({ type: 'image', url: `data:${source.media_type};base64,${source.data}` }))
  assert.deepEqual(matchImage(first([noteBlock, ...inline]), restart), completed)
  assert.equal(matchImage(first([noteBlock, ...inline.slice().reverse()]), restart), undefined)
  assert.deepEqual(matchHostedCheckpointEvidence({ ...checkpoint, prompt: '' },
    codex(first([{ type: 'text', text: '' }, ...codexImages])), undefined, witnesses), pending)
})

test('Claude validates image bytes, MIME and order and accepts an image-only original', () => {
  const first = (content: unknown[]) => claudeUser(1, null, receivedAt, content)
  const original = first([...claudeImages, noteBlock])
  const next = claudeUser(2, original, resumedAt, resume)
  const matchImage = (...records: RecordFields[]) => matchHostedCheckpointEvidence(checkpoint, claude(...records), note, witnesses)
  assert.deepEqual(matchImage(original, next, claudeAnswer(3, next, final)), completed)
  assert.equal(matchImage(first([...claudeImages.slice().reverse(), noteBlock])), undefined)
  assert.equal(matchImage(first([{ ...claudeImages[0], source: { ...claudeImages[0]!.source, media_type: 'image/gif' } },
    claudeImages[1], noteBlock])), undefined)
  assert.equal(matchImage(original, claudeUser(2, original, resumedAt, [...claudeImages, { type: 'text', text: resume }])), undefined)
  assert.deepEqual(matchHostedCheckpointEvidence({ ...checkpoint, prompt: '' },
    claude(first(claudeImages)), undefined, witnesses), pending)
})

for (const ai of ['Codex', 'Claude'] as const) {
  const snapshot = (...inputs: { timestamp: number; text: string }[]) => {
    if (ai === 'Codex') return codex(...inputs.map(({ timestamp, text }, index) => codexTurn(String(index), timestamp, text)))
    const records: RecordFields[] = []
    for (const { timestamp, text } of inputs) records.push(claudeUser(records.length, records.at(-1) ?? null, timestamp, text))
    return claude(...records)
  }
  const original = { timestamp: receivedAt, text: checkpoint.prompt }
  const first = { timestamp: resumedAt, text: resume }
  const second = { timestamp: nextResumeAt, text: resumeAgain }
  const unrelated = { timestamp: resumedAt + 30_000, text: '不相关的新问题' }

  test(ai + ' matches the old document note before accepting a delivered checkpoint', () => {
    const path = 'C:/uploads/report.txt'
    const file = { path, kind: 'file', name: 'report.txt', size: 42 }
    const parse = (attachments: unknown[]) => readLegacyOutbox({ items: [], manual_paused: true, turn_status: 'running', checkpoint: {
      run_id: checkpoint.runId, started_at: startedAt / 1000, status: 'running',
      native_session_id: nativeId, prompt: checkpoint.prompt, delivered: true, attachments,
    } }, { ai: ai === 'Codex' ? 'codex' : 'claude-code', id: nativeId }).checkpoint!
    const nativeText = checkpoint.prompt + '\n\n附件（已保存在本机）：\n- ' + path + '（report.txt，42 字节）'
    const { evidence, nativeDocumentText } = parse([file])
    assert.equal(nativeDocumentText, nativeText)
    assert.deepEqual(matchHostedCheckpointEvidence(evidence, snapshot({ ...original, text: nativeText }, first), nativeText), pending)
    assert.equal(matchHostedCheckpointEvidence(evidence, snapshot(original), nativeText), undefined)
    assert.equal(matchHostedCheckpointEvidence(evidence, snapshot({ ...original, text: nativeText.replace('42', '43') }), nativeText), undefined)
    assert.equal(parse([{ ...file, kind: 'image' }]).nativeDocumentText, undefined)
    assert.equal(parse([{ ...file, size: undefined }]).nativeDocumentText, undefined)
    const jpeg = { ...file, path: 'C:/uploads/photo.jpg', name: 'photo.jpg', kind: 'image', media_type: 'image/jpeg' }
    assert.deepEqual(parse([jpeg, file]).nativeImageInputs, [{ index: 0, path: jpeg.path, mime: jpeg.media_type }])
    assert.equal(parse([jpeg, file]).nativeDocumentText, nativeText)
    assert.equal(parse([jpeg]).nativeDocumentText, undefined)
    assert.equal(parse([jpeg, { ...file, kind: 'unknown' }]).nativeImageInputs, undefined)
  })

  test(ai + ' requires the original raw input followed only by the legacy restart sequence', () => {
    assert.deepEqual(match(snapshot(original)), pending)
    assert.deepEqual(match(snapshot({ timestamp: startedAt - 90_000, text: '此前正常会话' }, original, first, second)), pending)
    assert.deepEqual(match(snapshot(original, first)), pending)
    assert.equal(match(snapshot(first, second)), undefined, 'no original input')
    assert.equal(match(snapshot({ ...original, text: checkpoint.prompt + ' ' }, first)), undefined, 'original text differs')
    assert.equal(match(snapshot({ ...original, timestamp: startedAt - 1000 }, first)), undefined, 'stale original')
    assert.equal(match(snapshot(original, first, unrelated)), undefined, 'newer human input')
    assert.equal(match(snapshot(original, first, unrelated, second)), undefined, 'human input between restarts')
    assert.equal(match(snapshot(original, first, { ...second, text: checkpoint.prompt })), undefined, 'ambiguous repeated original')
    assert.equal(match(snapshot(original, { ...first, text: resumeAgain })), undefined, 'skipped attempt')
    assert.equal(match(snapshot(original, first, { ...second, text: resume })), undefined, 'repeated attempt')
    assert.equal(match(snapshot(original, { ...first, text: resume + '\n' })), undefined, 'modified template')
    assert.equal(match(snapshot(original, { ...first, text: '继续' })), undefined, 'unattributable retry text')
    assert.equal(match(snapshot(original, { ...first, text: legacyResume(1, resumedAt) })), undefined, 'future named start')
    assert.equal(match(snapshot(original, { ...first, text: legacyResume(1, startedAt - 60_000) })), undefined, 'old named start')
    assert.equal(match(snapshot(original, first, { ...second, text: legacyResume(2, startedAt) })), undefined, 'wrong predecessor')
    assert.equal(match(snapshot(original, { ...first, timestamp: original.timestamp })), undefined, 'parallel input')
  })
}

test('Codex refuses forks, overlapping turns and steer input, and returns only the latest completed answer', () => {
  const original = codexTurn('first', receivedAt, checkpoint.prompt, 'inProgress')
  const first = codexTurn('second', resumedAt, resume, 'failed', '未完成的前轮答复')
  const last = codexTurn('third', nextResumeAt, resumeAgain, 'completed', final)
  assert.deepEqual(match(codex(codexTurn('first', receivedAt, checkpoint.prompt, 'completed', final))), completed)
  assert.deepEqual(match(codex(original, first, last)), completed)
  assert.deepEqual(match(codex({ ...original, completedAt: first.startedAt }, first, last)), completed)
  assert.deepEqual(match(codex(original, first, { ...last, status: 'inProgress' })), pending)
  assert.deepEqual(match(codex(original, first, { ...last, items: [
    last.items[0]!, { type: 'agentMessage', phase: 'commentary', text: '仍在处理' },
  ] })), pending)
  assert.equal(match({ ...codex(original, first, last), id: 'another-thread' }), undefined)
  assert.equal(match({ ...codex(original, first, last), forkedFromId: 'parent' }), undefined)
  assert.equal(match({ ...codex(original, first, last), parentThreadId: 'parent' }), undefined)
  assert.equal(match(codex({ ...original, completedAt: first.startedAt + 1 }, first, last)), undefined)
  assert.equal(match(codex(original, { ...first, id: original.id }, last)), undefined)
  assert.equal(match(codex({ ...original, items: [...original.items, codexTurn('steer', receivedAt, '人工追加').items[0]!] },
    first, last)), undefined)
  assert.equal(match(codex(original, first, { ...last, items: [last.items[0]!, {
    type: 'agentMessage', phase: 'final_answer', text: '答'.repeat(700_000),
  }] })), undefined, 'existing proof size limit in bytes')
})

test('Claude requires one main parent chain and returns only its latest terminal answer', () => {
  const original = claudeUser(1, null, receivedAt, checkpoint.prompt)
  const partial = claudeAnswer(2, original, '前轮阶段答复', null)
  const environment = claudeRecord(3, partial, { type: 'attachment', attachment: { type: 'environment' } })
  const first = claudeUser(4, environment, resumedAt, [{ type: 'text', text: resume }])
  const tool = claudeUser(5, first, resumedAt + 10_000, [{ type: 'tool_result', tool_use_id: 'tool-one' }])
  const last = claudeUser(6, tool, nextResumeAt, resumeAgain)
  const answer = claudeAnswer(7, last, final)
  const history = [original, partial, environment, first, tool, last]
  assert.deepEqual(match(claude(original, claudeAnswer(2, original, final))), completed)
  assert.deepEqual(match(claude(...history, answer)), completed)
  assert.deepEqual(match(claude(...history)), pending)
  assert.deepEqual(match(claude(...history, { ...answer, isApiErrorMessage: true })), pending)
  assert.equal(match(claude(...history, { ...answer, parentUuid: first.uuid })), undefined, 'branched answer')
  assert.equal(match(claude(...history, claudeAnswer(8, first, '并行分支', null), answer)), undefined)
  assert.equal(match(claude(original, { ...partial, timestamp: new Date(resumedAt + 1).toISOString() }, environment, first)),
    undefined, 'restart predates a predecessor record')
  assert.equal(match(claude(original, partial, environment, { ...first, parentUuid: original.uuid })), undefined, 'branched restart')
  assert.equal(match(claude(original, { ...first, parentUuid: original.uuid, isSidechain: true })), undefined, 'sidechain restart')
  assert.equal(match(claude(original, { ...first, parentUuid: original.uuid, logicalParentUuid: original.uuid })), undefined)
  assert.equal(match(claude(...history, { ...answer, sessionId: 'foreign-session' })), undefined)
  assert.equal(match(claude(...history, { ...answer, uuid: first.uuid })), undefined)
  assert.equal(match(claude(original, { ...environment, parentUuid: original.uuid,
    attachment: { type: 'queued_command', prompt: '人工追加', origin: { kind: 'human' } } }, first)), undefined)
  assert.equal(match(claude(...history, answer).subarray(0, -1)), undefined, 'truncated native evidence')
})

