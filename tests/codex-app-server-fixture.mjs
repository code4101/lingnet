import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const goalFile = process.env.GOAL_TEST_FILE
if (goalFile) assert.deepEqual(process.argv.slice(2, 5), ['app-server', '--listen', 'stdio://'])
else assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://'])
const threadId = 'codex-approved-thread'
const turnId = 'codex-approval-turn'
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
const notify = (method, params) => emit({ method, params: { threadId, turnId, ...params } })
let command
let questionPrompt
let approvalPolicy
let threadMethod
let goalTurn = false
function answer(text) {
  notify('item/reasoning/summaryTextDelta', { itemId: 'thinking', delta: '本轮推理' })
  notify('item/reasoning/textDelta', { turnId: 'old-turn', itemId: 'thinking', delta: '其他轮次' })
  notify('item/agentMessage/delta', { itemId: 'answer', delta: text })
  notify('item/completed', { item: { id: 'answer', type: 'agentMessage', text } })
  notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 },
    last: { inputTokens: 4, outputTokens: 1 }, modelContextWindow: 100 } })
  notify('thread/tokenUsage/updated', { turnId: 'old-turn', tokenUsage: { last: { inputTokens: 3000 }, modelContextWindow: 4000 } })
  notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 5, outputTokens: 2 } } })
  notify('turn/completed', { turn: { id: turnId, status: 'completed' } })
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize') emit({ id, result: {} })
  else if (method === 'initialized') continue
  else if (method === 'thread/start' || method === 'thread/resume') {
    threadMethod = method
    approvalPolicy = params.approvalPolicy
    assert.equal(params.sandbox, 'read-only')
    emit({ id, result: { thread: { id: threadId }, model: 'gpt-5.4', approvalPolicy, sandbox: { type: 'readOnly' } } })
  } else if (method === 'turn/start') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.input[0].type, 'text')
    const turn = { id: turnId, status: 'inProgress' }
    emit({ id, result: { turn } })
    notify('turn/started', { turn })
    if (goalFile && params.input[0].text === '等待目标控制') { goalTurn = true; continue }
    const input = params.input.map(item => item.text ?? '').join('\n')
    if (goalFile && ['建立续跑线程', '普通消息先发'].includes(input)) {
      answer(input === '建立续跑线程' ? '原生线程已保存' : '普通消息已完成')
      continue
    }
    if (goalFile && input.startsWith('Continue working toward the active thread goal.')) {
      assert.equal(threadMethod, 'thread/resume')
      const goal = JSON.parse(readFileSync(goalFile, 'utf8'))
      assert.equal(goal.status, 'active')
      assert.match(input, /Tokens used: (87|88); token budget: 400/)
      if (goal.holdContinuation) continue
      goal.tokensUsed++
      if (goal.tokensUsed === 89) goal.status = 'complete'
      writeFileSync(goalFile, JSON.stringify(goal))
      answer('目标续跑轮次 ' + (goal.tokensUsed - 87))
      continue
    }
    if (input.includes('【已送达的后续引导】')) {
      assert.equal(threadMethod, 'thread/start')
      assert.match(input, /等待接替引导/)
      assert.match(input, /需要换线程/)
      assert.match(input, /接替附件内容/)
      answer('新线程接替完成')
      continue
    }
    if (['等待引导', '等待接替引导'].includes(params.input[0].text)) continue
    const shared = params.input[0].text === '共享组提问'
    const asks = shared || ['提出问题', '过期问题', '跳过问题'].includes(params.input[0].text)
    assert.equal(approvalPolicy, shared ? 'never' : 'on-request')
    assert.equal(params.collaborationMode.mode, asks ? 'plan' : 'default')
    if (asks) {
      questionPrompt = params.input[0].text
      const questions = [
        { id: 'color', header: '颜色', question: '选择颜色', options: [
          { label: '蓝色', description: '第一个测试选项' }, { label: '绿色', description: '第二个测试选项' },
        ] },
        { id: 'note', header: '备注', question: '填写测试备注', isSecret: true, isOther: true,
          options: [{ label: '默认备注', description: '可改用其他内容' }] },
      ]
      const method = 'item/tool/requestUserInput'
      if (shared) emit({ id: 'shared-approval', method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, itemId: 'command', command: 'Get-Location', cwd: process.cwd() } })
      emit({ id: 'foreign-question', method, params: { threadId, turnId: 'other-turn', questions } })
      emit({ id: 'question', method, params: { threadId, turnId, questions, autoResolutionMs: questionPrompt === '过期问题' ? 80 : null } })
      continue
    }
    const file = params.input[0].text === '检查补丁'
    command = file ? { id: 'review-file', type: 'fileChange', changes: [{ path: 'fixture.txt', diff: '+仅测试改动' }] }
      : { id: 'review-command', type: 'commandExecution', command: 'Get-Location', cwd: process.cwd() }
    const approval = file ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval'
    notify('item/started', { item: command })
    emit({ id: 'foreign', method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId: 'other-turn', itemId: command.id } })
    emit({ id: 'ask', method: approval,
      params: { threadId, turnId, itemId: command.id, availableDecisions: ['accept', 'decline'] } })
    if (params.input[0].text === '原生撤销') {
      notify('serverRequest/resolved', { requestId: 'ask' })
      answer('原生请求已撤销')
    }
  } else if (goalFile && method?.startsWith('thread/goal/')) {
    assert.equal(params.threadId, threadId)
    const goal = JSON.parse(readFileSync(goalFile, 'utf8'))
    if (method === 'thread/goal/get') emit({ id, result: { goal } })
    else if (method === 'thread/goal/set') {
      assert.equal(params.origin, 'user')
      assert.equal(params.tokenBudget, undefined)
      goal.status = params.status
      writeFileSync(goalFile, JSON.stringify(goal))
      emit({ id, result: { goal } })
    } else if (method === 'thread/goal/clear') {
      assert.equal(params.origin, 'user')
      writeFileSync(goalFile, 'null')
      emit({ id, result: { cleared: goal !== null } })
      if (goalTurn) answer('目标清除后本轮正常结束')
    }
  } else if (method === 'turn/steer') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.expectedTurnId, turnId)
    const text = params.input[0].text
    if (text === '拒绝引导') { emit({ id, error: { code: -32602, message: 'turn unavailable' } }); continue }
    if (text === '回执丢失') { answer('原轮完成，回执丢失'); break }
    if (text.includes('需要换线程')) {
      assert.match(text, /接替附件内容/)
      emit({ id, result: { turnId } })
      notify('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: 'Session not found' } } })
      continue
    }
    assert.match(text, /请继续核对/)
    assert.match(text, /引导附件内容/)
    emit({ id, result: { turnId } })
    answer('同轮收到引导')
  } else if (id === 'foreign' || id === 'shared-approval') assert.equal(result.decision, 'decline')
  else if (id === 'foreign-question') assert.deepEqual(result, { answers: {} })
  else if (id === 'question') {
    if (questionPrompt === '提出问题' || questionPrompt === '共享组提问') {
      assert.deepEqual(result, { answers: { color: { answers: ['绿色'] }, note: { answers: ['测试备注'] } } })
      answer('已收到本轮回答')
    } else {
      assert.deepEqual(result, { answers: {} })
      answer('已跳过本轮提问')
    }
  }
  else if (id === 'ask') {
    notify('item/completed', { item: { ...command, status: result.decision === 'accept' ? 'completed' : 'declined' } })
    answer(result.decision === 'accept' ? '已批准本次' : '已拒绝本次')
  }
}
