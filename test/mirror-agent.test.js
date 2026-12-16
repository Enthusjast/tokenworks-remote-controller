import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as turn } from 'node:timers/promises'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, foldConsumedWork } from '@deepseek-ai/dsh-agent'
import { createUserMessage, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { publishMirror } from '../lib/mirror.js'

const legacy = process.env.TOKENWORKS_DSH_VERSION === '0.2.2-rc.5'
const { SessionStore } = legacy ? await import('@deepseek-ai/dsh-session') : await import('@deepseek-ai/dsh-session-store')
const text = value => [{ type: 'text', text: value }]
const prompt = (value, rpcId) => createUserMessage({ content: text(value), source: { kind: 'user', ...(rpcId && { rpcId }) } })
const receipt = (requestId, extra = {}) => ({ id: randomUUID(), kind: 'user-message', rev: 1, turnId: 'remote',
  from: 'this-device', requestId, parts: text('remote copy'), ...extra })
const answer = (value, extra = {}) => ({ id: 'answer', kind: 'assistant-message', rev: 1, turnId: 'remote', text: value, streaming: true, ...extra })
const failure = (code, uncertain = false) => Object.assign(new Error('private server detail'), { code, uncertain })

/** 不替换 Session 或其投影：让原生验证、发布、turnBoundary 与 consumedWork 直接消费日志。 */
async function realMirror(t, source = {}) {
  const ctx = new Context()
  let mirror
  t.after(async () => {
    try { await mirror?.dispose() } finally { await ctx.fiber.dispose() }
  })
  if (!legacy) await ctx.plugin((await import('@deepseek-ai/dsh-session-data')).SessionDataService).inertia
  for (const service of [SessionStore, SessionProjectionRegistry, AgentRegistry]) await ctx.plugin(service).inertia
  const frames = []
  ctx.on('agent/assistant-stream', ({ frame }) => frames.push(frame))
  mirror = await publishMirror(ctx, { id: randomUUID(), cwd: '/remote/test', createSource: () => source, streamDelay: 1000 })
  const { session, agent } = mirror
  return {
    ...mirror, ctx, frames, boundary: () => ctx.get('agents').turnBoundaryOf(session),
    log: () => session.snapshotEvents(), events: type => session.snapshotEvents().filter(event => event.type === type),
    settle() { agent.setRunning(false); return agent.whenIdle() },
  }
}

test('only an actual this-device receipt claims its original input, within the corresponding turn', async t => {
  const sent = Promise.withResolvers()
  const returned = Promise.withResolvers()
  const { ctx, agent, boundary, events, log, settle } = await realMirror(t, {
    prompt(request) { sent.resolve(request); return returned.promise },
  })
  const message = prompt('local')
  const claimed = []
  ctx.on('agent/inbox/claimed', payload => claimed.push([payload.message.id, payload.turn, boundary().openTurnStartSeq]))
  agent.followup(message)
  agent.applyItem(receipt(undefined, { from: 'desktop' }))
  agent.applyItem(receipt(message.id)) //尚未开始投递
  const { requestId } = await sent.promise
  assert.equal(requestId, message.id)
  agent.applyItem(receipt(requestId, { from: 'other-device', parts: text('你是谁？') }))
  assert.equal(agent.inbox.hasPending, true)
  const event = receipt(requestId)
  agent.applyItem(event)
  agent.applyItem({ ...event, rev: 2 })
  agent.applyItem(receipt(requestId))
  returned.reject(failure('late-refusal'))
  await settle()
  const start = events('turn/start')[0]
  assert.deepEqual(claimed, [[message.id, 1, start.seq]])
  assert.deepEqual(events('user/message').map(({ data }) => data.content[0].text), [
    'remote copy', 'remote copy', '你是谁？', 'local',
  ])
  assert.equal(events('user/message').at(-1).data.id, message.id)
  assert.equal(events('agent/inbox/spliced').at(-1).data.outcome, undefined)
  assert.equal(foldConsumedWork(log()).end.data.turn, 1)
  assert.equal(boundary().openTurnStartSeq, null)
  assert.deepEqual(agent.issues, [])
})

test('timeout survives a pause without resend; reconciliation and manual retry reuse the exact RPC identity', async t => {
  const requests = []
  let changes = 0
  const { agent, events, settle } = await realMirror(t, {
    prompt(request) { requests.push(request); throw failure('timeout', true) },
    changed() { changes++ },
  })
  const rpc = randomUUID()
  const message = prompt('first', rpc)
  agent.followup(message)
  await agent.whenIdle()
  assert.deepEqual(agent.issues, [{ code: 'prompt-uncertain', requestId: rpc }])
  assert.equal(changes, 1)
  agent.setPaused(true)
  assert.throws(() => agent.followup(prompt('offline')), { code: 'not-connected' })
  assert.throws(() => agent.retry(rpc), { code: 'not-connected' })
  agent.setPaused(false)
  await turn()
  assert.equal(requests.length, 1)
  agent.retry(rpc)
  assert.throws(() => agent.retry(rpc), { code: 'not-retryable' })
  await agent.whenIdle()
  assert.deepEqual(requests.map(item => [item.mode, item.requestId, item.message.id]), [['queue', rpc, message.id], ['queue', rpc, message.id]])
  agent.setPaused(true)
  agent.applyItem(receipt(rpc))
  agent.setPaused(false)
  await settle()
  assert.deepEqual(agent.issues, [])
  assert.equal(agent.inbox.hasPending, false)
  assert.equal(events('user/message').length, 1)
  assert.equal(events('agent/inbox/spliced').some(event => event.data.outcome === 'canceled'), false)
  assert.throws(() => agent.retry(rpc), { code: 'not-retryable' })
})

test('explicit rejection discards the prompt, whereas failed uploads can be retried with original data', async t => {
  const requests = []
  const { agent, events, settle } = await realMirror(t, {
    async prompt(request) {
      requests.push(request)
      if (requests.length === 1) throw failure('attachment-unavailable')
      if (requests.length === 2) throw failure('attachment-upload-failed')
    },
  })
  const message = prompt('image')
  agent.followup(message)
  await agent.whenIdle()
  assert.deepEqual(agent.issues, [{ code: 'attachment-unavailable', requestId: message.id }])
  assert.equal(events('agent/inbox/spliced').at(-1).data.outcome, 'canceled')
  assert.equal(agent.inbox.hasPending, false)
  agent.followup(message)
  await agent.whenIdle()
  assert.equal(agent.inbox.hasPending, true)
  assert.deepEqual(agent.issues, [{ code: 'attachment-upload-failed', requestId: message.id }])
  agent.retry(message.id)
  await agent.whenIdle()
  assert.equal(requests[2].message, message)
  assert.equal(requests[2].requestId, requests[1].requestId)
  agent.applyItem(receipt(message.id))
  await settle()
  agent.followup(message)
  await agent.whenIdle()
  assert.notEqual(requests[3].requestId, message.id)
  agent.applyItem(receipt(requests[3].requestId, { turnId: 'next' }))
  await settle()
  assert.deepEqual(agent.issues, [])
})

test('FIFO delivery lanes allow steering through a blocked followup and refuse edits of submitted work', async t => {
  const sent = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const calls = []
  const { agent, events } = await realMirror(t, { async prompt(request) {
    calls.push([request.mode, request.message.content[0].text])
    if (calls.length === 1) { sent.resolve(); await gate.promise }
  } })
  const first = prompt('a')
  const second = prompt('b')
  agent.followup(first)
  agent.followup(second)
  await sent.promise
  assert.equal(agent.inbox.replace(second.id, prompt('c')), true)
  assert.throws(() => agent.inbox.remove(first.id), { code: 'prompt-delivered' })
  assert.throws(() => agent.inbox.splice('next-turn', 0, 2, []), { code: 'prompt-delivered' })
  agent.steer(prompt('s1'))
  agent.steer(prompt('s2'))
  await turn()
  assert.deepEqual(calls, [['queue', 'a'], ['interrupt', 's1'], ['interrupt', 's2']])
  assert.throws(() => agent.inbox.replace(agent.inbox.nextStep[0].id, prompt('edit')), { code: 'prompt-delivered' })
  gate.resolve()
  await agent.whenIdle()
  assert.deepEqual(calls.at(-1), ['queue', 'c'])
  assert.deepEqual(events('agent/inbox/spliced').filter(event => event.data.outcome).map(event => event.data.start), [1])
})

test('true idle follows maintenance, its released prompt and a waiting remote turn', async t => {
  const gate = Promise.withResolvers()
  const sent = Promise.withResolvers()
  const { agent, ctx, boundary, settle } = await realMirror(t, { prompt: sent.resolve })
  const status = []
  ctx.on('agent/status', ({ status: next }) => status.push(next))
  const maintenance = agent.runMaintenance(() => gate.promise)
  let idle = false
  const waited = agent.whenIdle().then(() => { idle = true })
  assert.throws(() => agent.runMaintenance(async () => 0), /active work/)
  agent.followup(prompt('queued'))
  await turn()
  assert.equal(agent.status, 'idle')
  assert.equal(idle, false)
  assert.equal(agent.inbox.hasPending, true)
  gate.resolve(42)
  assert.equal(await maintenance, 42)
  const request = await sent.promise
  agent.applyItem(receipt(request.requestId))
  agent.setRunning(true)
  await turn()
  assert.equal(idle, false)
  assert.equal(boundary().lastTurn, 1)
  assert.equal(agent.status, 'running')
  assert.throws(() => agent.runMaintenance(async () => 0), /active work/)
  await settle()
  await waited
  assert.deepEqual(status, ['running', 'idle'])
  await assert.rejects(agent.runMaintenance(() => { throw new Error('sync') }), /sync/)
  await assert.rejects(agent.runMaintenance(async () => { throw new Error('async') }), /async/)
  assert.equal(await agent.runMaintenance(async () => 'ready'), 'ready')
})

test('local maintenance cancellation never stops the remote; failed stops are coalesced and do not close a turn', async t => {
  const pending = Promise.withResolvers()
  let calls = 0
  const { agent, events, boundary, settle } = await realMirror(t, { async cancel() { if (++calls === 1) await pending.promise } })
  let signal
  const local = agent.runMaintenance(value => { signal = value; return Promise.resolve() })
  agent.cancel({ kind: 'parent' })
  await local
  assert.deepEqual(signal.reason, { kind: 'parent' })
  assert.equal(calls, 0)
  agent.setRunning(true)
  agent.cancel({ kind: 'user' })
  agent.cancel({ kind: 'user' })
  assert.equal(calls, 1)
  assert.deepEqual(agent.issues, [{ code: 'cancel-pending' }])
  pending.reject(failure('session-unavailable'))
  await turn()
  assert.deepEqual(agent.issues, [{ code: 'cancel-unconfirmed' }])
  assert.notEqual(boundary().openTurnStartSeq, null)
  assert.equal(events('turn/end').length, 0)
  agent.cancel({ kind: 'user' })
  await turn()
  assert.equal(calls, 2)
  assert.deepEqual(agent.issues, [{ code: 'cancel-pending' }])
  assert.equal(events('turn/end').length, 0)
  await settle()
  assert.deepEqual(events('turn/end')[0].data.reason, { kind: 'aborted', reason: { kind: 'user' } })
  assert.deepEqual(agent.issues, [])
})

test('early remote idle wins over a late stop error, but maintenance waits for the cancellation RPC', async t => {
  const result = Promise.withResolvers()
  const { agent, events } = await realMirror(t, { cancel: () => result.promise })
  agent.setRunning(true)
  agent.cancel({ kind: 'user' })
  agent.setRunning(false)
  assert.throws(() => agent.runMaintenance(async () => 0), /active work/)
  result.reject(failure('timeout'))
  await agent.whenIdle()
  assert.deepEqual(agent.issues, [])
  assert.equal(events('turn/end').length, 1)
  assert.equal(await agent.runMaintenance(async () => 1), 1)
})

test('teardown detaches the real stores and does not send a remote cancellation', async t => {
  let stops = 0
  const { agent, ctx, dispose } = await realMirror(t, { cancel() { stops++ } })
  agent.setRunning(true)
  const idle = agent.whenIdle()
  await dispose()
  await idle
  assert.equal(ctx.get('agents').get(agent.id), undefined)
  assert.equal(ctx.get('sessions').get(agent.id), undefined)
  assert.equal(stops, 0)
})

test('history, live tool results, notices and a model change preserve native turn boundaries', async t => {
  const { agent, events, boundary, settle } = await realMirror(t)
  agent.setModel({ id: 'model-A', label: 'Model A' })
  const selection = agent.model.current()
  assert.deepEqual(selection, { provider: 'tokenworks-remote', model: 'model-A' })
  assert.throws(() => agent.model.select({ provider: 'local', model: 'different' }), { code: 'remote-model-readonly' })
  agent.beginHistory('history')
  agent.applyItem(receipt(undefined, { turnId: 'history', from: 'other-device', parts: [{ type: 'image' }] }))
  agent.endHistory()
  agent.beginHistory('live')
  const tool = { id: 'tool', kind: 'tool-call', turnId: 'live', rev: 1, callId: 'call', toolName: 'read', input: { text: 'a', truncated: true }, status: 'running' }
  agent.applyItem(tool)
  agent.setRunning(true)
  agent.applyItem({ ...tool, rev: 2, status: 'error', output: { text: '![x](evil)', truncated: true } })
  assert.equal(boundary().lastTurn, 2)
  const call = events('tool/call')[0]
  const result = events('tool/result')[0]
  assert.deepEqual(result.sourceEventSeqs, [call.seq])
  assert.equal(call.data.turn, result.data.turn)
  assert.match(call.data.arguments, /已截断/)
  assert.equal(result.data.message.isError, true)
  assert.match(result.data.message.content[0].text, /已截断/)
  assert.doesNotMatch(result.data.message.content[0].text, /!\[/)
  agent.applyItem({ id: 'info', kind: 'notice', level: 'warning', text: '<img src=x>', turnId: 'live' })
  agent.applyItem({ id: 'approval', kind: 'approval', state: 'allowed', by: 'desktop', turnId: 'live' })
  agent.applyItem({ id: 'question', kind: 'question', state: 'answered', turnId: 'live' })
  agent.applyItem({ id: 'future', kind: 'not-yet-understood', turnId: 'live', text: 'untrusted' })
  agent.setModel({ id: 'model-B', label: 'Model B' })
  agent.applyItem(answer('new turn', { streaming: false }))
  await settle()
  const messages = events('assistant/message').map(event => event.data.message)
  assert.equal(events('user/message')[0].data.content[0].text, '（远端图片，请在远程历史中按需查看）')
  assert.match(messages[0].content[0].text, /警告.*&lt;img/)
  assert.match(messages[1].content[0].text, /已允许.*目标电脑/)
  assert.match(messages[2].content[0].text, /已回答/)
  assert.match(messages[3].content[0].text, /目标电脑上查看/)
  assert.equal(messages[0].source.model, 'model-A')
  assert.equal(messages[4].source.model, 'model-B')
  assert.deepEqual(events('turn/end').map(event => event.data.turn), [1, 2, 3])
})

test('the authoritative revision replaces equal, shorter, longer and empty live text; abandoned attempts never commit', async t => {
  const { agent, events, frames, settle } = await realMirror(t)
  const revisions = ['126', '12', '校正 ![x](example)', '']
  for (const [index, value] of revisions.entries()) {
    const id = `item-${index}`
    const initial = answer('128', { id })
    agent.applyItem(initial)
    agent.applyItem({ ...initial, rev: 2, text: value, streaming: false })
    agent.applyItem(initial)
  }
  await settle()
  const messages = events('assistant/message')
  assert.deepEqual(messages.map(event => event.data.message.content[0].text), ['126', '12', '校正 ！[x](example)', ''])
  assert.equal(frames.filter(frame => frame.outcome?.kind === 'abandoned').length, 4)
  for (const message of messages) {
    const end = frames.find(frame => frame.outcome?.seq === message.seq)
    const source = frames.filter(frame => frame.attemptId === end.attemptId && frame.type === 'chunk')
    assert.equal(end.index, source.length)
    assert.deepEqual(expandAssistantStream(message.data.stream), source.map(({ time, chunk }) => ({ time, chunk })))
  }
  assert.deepEqual(frames.map(frame => frame.revision), frames.map((_, index) => index + 1))
})

test('coalescing flushes before tools, ignores gaps, restarts n after reconnect and keeps trailing punctuation', async t => {
  const { agent, events, frames, settle } = await realMirror(t)
  const delta = (n, append) => agent.applyDelta({ id: 'answer', n, append })
  const chunks = () => frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text)
  agent.beginHistory('remote')
  agent.applyItem(answer(''))
  delta(0, 'if (!')
  delta(1, 'ready')
  delta(2, ')')
  assert.deepEqual(chunks(), ['if ('])
  agent.applyItem({ id: 'tool', kind: 'tool-call', turnId: 'remote', callId: 'call', toolName: 'example', status: 'running' })
  assert.deepEqual(chunks(), ['if (', '!ready)'])
  delta(4, 'gap')
  delta(3, 'late')
  agent.setPaused(true)
  agent.setPaused(false)
  delta(0, ' return!')
  agent.applyItem(answer('if (!ready) return!', { rev: 2, streaming: false }))
  await settle()
  assert.equal(chunks().join(''), 'if (!ready) return!')
  assert.equal(events('assistant/message')[0].data.message.content[0].text, chunks().join(''))
  assert.equal(events('turn/start').length, 1)
})

test('DSH accepts normalized splice coordinates and no duplicate pending ids', async t => {
  const { agent, events } = await realMirror(t)
  const first = prompt('first')
  const second = prompt('second')
  agent.inbox.splice('next-turn', -0.5, NaN, [first])
  agent.inbox.splice('next-turn', Infinity, 0, [second])
  assert.throws(() => agent.inbox.splice('next-turn', 1, 1, [first]), /already pending/)
  assert.throws(() => agent.inbox.splice('next-turn', 0, 1, [first, first]), /already pending/)
  agent.inbox.splice('next-turn', NaN, 1e200, [])
  assert.deepEqual(events('agent/inbox/spliced').map(({ data }) => [data.start, data.removedCount]), [[0, undefined], [1, undefined], [0, 2]])
  assert.equal(agent.inbox.hasPending, false)
})
