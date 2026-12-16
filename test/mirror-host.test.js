import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { afterEach, beforeEach } from 'node:test'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { MirrorHost, mirrorSessionId } from '../lib/mirror-host.js'
import { MirrorWorkspaces, withWorkspaceLock } from '../lib/mirror-workspaces.js'

const HOST = { id: 'host-1', name: '实验室电脑' }
const basic = ['sessions.list', 'sessions.follow', 'sessions.prompt']
const workspaceHello = { capabilities: [...basic, 'workspaces.list'] }
const createHello = { capabilities: [...workspaceHello.capabilities, 'sessions.create'] }
const summary = (id, over = {}) => ({ id, title: `会话 ${id}`, workspaceId: 'w1', state: 'idle', updatedAt: 1, model: { id: 'm', label: 'M' }, pending: { approvals: 0, questions: 0 }, ...over })
const item = (id, seq, kind, over = {}) => ({ id, seq, rev: 1, time: seq, turnId: 't1', kind, ...over })

function channel({ sessions = [], items = {}, approvals = [], questions = [], workspaces = [{ id: 'w1', title: '论文', path: '/workspace/thesis' }], created = 's_new', respond, afterResult } = {}) {
  const calls = []
  let nextSub = 100
  const response = ({ method, params, sub }) => {
    if (method === 'workspaces.list') return { items: workspaces }
    if (method === 'sessions.create') return { sessionId: created }
    if (method === 'sessions.watch') return { sub }
    if (method === 'sessions.list') return { items: sessions }
    if (method === 'sessions.open') return { sub, mode: 'snapshot', summary: sessions.find(entry => entry.id === params.sessionId) ?? summary(params.sessionId), items: items[params.sessionId] ?? [], hasMore: false }
    if (method === 'approvals.watch') return { sub, items: approvals }
    if (method === 'questions.watch') return { sub, items: questions }
    return {}
  }
  const request = async (method, params = {}, onResult) => {
    const call = { method, params, sub: method.endsWith('watch') || method === 'sessions.open' ? nextSub++ : undefined }
    calls.push(call)
    const result = await (respond?.(call, () => response(call)) ?? response(call))
    onResult?.(result)
    afterResult?.(call, result)
    return result
  }
  return { request, calls, subFor: (method, sessionId) => calls.findLast(call => call.method === method && (sessionId === undefined || call.params.sessionId === sessionId))?.sub }
}

function registry() {
  const workspaces = []
  return {
    workspaces,
    get: id => workspaces.find(workspace => workspace.id === id),
    async create(path, title) {
      // 真实注册表：同一条路径返回已有记录，不改标题。
      const existing = workspaces.find(entry => entry.path === path)
      if (existing) return existing
      const workspace = { id: `ws-${workspaces.length + 1}`, path, title, attached: [], detached: [], sessionIds: [],
        async attachSession(id) { this.attached.push(id); this.sessionIds.unshift(id) },
        async detachSession(id) { this.detached.push(id); this.sessionIds = this.sessionIds.filter(entry => entry !== id) },
        async setTitle(next) { this.title = next } }
      workspaces.push(workspace)
      return workspace
    },
  }
}

function context({ approval, userQuestions, registry: store = registry() } = {}) {
  const renamed = []
  const services = {
    workspaceRegistry: store,
    sessionTitle: { rename: (session, title) => renamed.push({ id: session.id, title }) },
    ...(approval ? { approval } : {}),
    ...(userQuestions ? { userQuestions } : {}),
  }
  return { ctx: { get: name => services[name] }, workspaces: store.workspaces, registry: store, renamed }
}

function publisher() {
  const published = []
  const publish = async (ctx, { id, cwd, createSource }) => {
    const agent = { items: [], deltas: [], running: false, turns: 0, ended: 0,
      applyItem(value) { this.items.push(value) }, applyDelta(value) { this.deltas.push(value) },
      setPaused(value) { this.paused = value }, setModel(model) { this.model = model },
      setRunning(value) { this.running = value }, beginHistory(id) { this.turnId = id; this.turns += 1 }, endHistory() { this.ended += 1 } }
    const record = { id, cwd, agent, session: { id }, source: createSource(agent), disposed: false, async dispose() { this.disposed = true } }
    published.push(record)
    return record
  }
  return { publish, published }
}

let root
const mirrors = new Set()
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'tw-mirror-host-')) })
afterEach(async () => {
  await Promise.all([...mirrors].map(mirror => mirror.stop()))
  mirrors.clear()
  await rm(root, { recursive: true, force: true })
})

const host = (options = {}) => {
  const { ctx, workspaces, registry: store, renamed } = context(options)
  const { publish, published } = publisher()
  const mirror = new MirrorHost(ctx, { directory: root, publish: options.publish ?? publish, onChange: options.onChange, historyLimit: options.historyLimit })
  mirrors.add(mirror)
  return { mirror, workspaces, registry: store, renamed, published }
}

/** 发布被扣住的发布器：用来验证「发布在途时拆除」这条竞态。 */
function gatedPublisher() {
  const base = publisher()
  let release
  let entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const publish = async (ctx, options) => {
    entered()
    await gate
    const record = await base.publish(ctx, options)
    record.disposeCalls = 0
    const dispose = record.dispose.bind(record)
    record.dispose = async () => { record.disposeCalls += 1; await dispose() }
    return record
  }
  return { publish, published: base.published, entered: started, release: () => release() }
}


test('mirror ids are namespaced per host and session', () => {
  const first = mirrorSessionId('host-1', 's_1')
  assert.notEqual(first, mirrorSessionId('host-2', 's_1'))
  assert.notEqual(first, mirrorSessionId('host-1', 's_2'))
  assert.match(first, /^remote-[A-Za-z0-9_-]{12}-s_1$/)
  assert.match(mirrorSessionId('host-1', '会话/一'), /^remote-[A-Za-z0-9_-]{12}-/)
})

test('start publishes a mirror per remote session, replays history by turn and registers the workspace', async () => {
  const sessions = [summary('s_1', { state: 'running' }), summary('s_2')]
  const items = { s_1: [item('i1', 1, 'user-message', { parts: [{ type: 'text', text: '你好' }] }), item('i2', 2, 'assistant-message', { text: '在的', streaming: false }),
    item('i3', 3, 'user-message', { turnId: 't2', parts: [{ type: 'text', text: '再来' }] })] }
  const link = channel({ sessions, items })
  const { mirror, workspaces, renamed, published } = host()
  await mirror.start({ channel: link, hello: workspaceHello, host: HOST })
  await mirror.ready()

  assert.deepEqual(mirror.sessions, ['s_1', 's_2'])
  const [workspace] = workspaces
  assert.equal(workspace.title, '实验室电脑-论文')
  assert.deepEqual(workspace.attached, published.map(entry => entry.id))
  assert.deepEqual(workspace.detached, published.map(entry => entry.id), 'stale ids are detached before attaching')
  assert.deepEqual(renamed, published.map(entry => ({ id: entry.id, title: entry.id === published[0].id ? '会话 s_1' : '会话 s_2' })))
  assert.equal(published[0].agent.turns, 2, 'one history turn per remote turnId')
  assert.equal(published[0].agent.ended, 1)
  assert.equal(published[0].agent.turnId, 't2')
  assert.deepEqual(published[0].agent.items.map(entry => entry.id), ['i1', 'i2', 'i3'])
  assert.equal(published[0].agent.running, true, 'a running remote session keeps the mirror turn open')
  assert.equal(published[1].agent.running, false)
  assert.equal(link.calls.filter(call => call.method === 'sessions.open').length, 2)
})

test('a target without session following is refused before anything is published', async () => {
  const link = channel({ sessions: [summary('s_1')] })
  const { mirror, published } = host()
  await assert.rejects(mirror.start({ channel: link, hello: { capabilities: ['sessions.list'] }, host: HOST }), /sessions.follow/)
  assert.equal(published.length, 0)
})

test('live items, deltas and summaries reach the right mirror', async () => {
  const link = channel({ sessions: [summary('s_1')] })
  const { mirror, published } = host()
  await mirror.start({ channel: link, host: HOST })
  const sub = link.subFor('sessions.open', 's_1')
  mirror.accept({ sub, event: 'item.add', data: item('i9', 9, 'assistant-message', { text: '', streaming: true }) })
  mirror.accept({ sub, event: 'item.delta', data: { id: 'i9', n: 0, append: '逐字' } })
  mirror.accept({ sub, event: 'session.summary', data: summary('s_1', { state: 'running', title: '改名了' }) })
  assert.deepEqual(published[0].agent.items.map(entry => entry.id), ['i9'])
  assert.deepEqual(published[0].agent.deltas, [{ id: 'i9', n: 0, append: '逐字' }])
  assert.equal(published[0].agent.running, true)

  const list = link.subFor('sessions.watch')
  mirror.accept({ sub: list, event: 'session.upsert', data: summary('s_2') })
  await mirror.ready()
  assert.deepEqual(mirror.sessions, ['s_1', 's_2'])
  mirror.accept({ sub: list, event: 'session.remove', data: { id: 's_2' } })
  await mirror.ready()
  assert.deepEqual(mirror.sessions, ['s_1'])
  assert.equal(published[1].disposed, true)
})

test('the composer sends queue and interrupt prompts with text parts, and cancel stops the remote turn', async () => {
  const link = channel({ sessions: [summary('s_1')] })
  const { mirror, published } = host()
  await mirror.start({ channel: link, host: HOST })
  const { source } = published[0]
  const requestId = randomUUID()
  await source.prompt({ requestId, mode: 'queue', message: { content: [{ type: 'text', text: '第一句' }] } })
  await source.prompt({ requestId: randomUUID(), mode: 'interrupt', message: { content: [{ type: 'text', text: '插一句' }] } })
  await assert.rejects(source.prompt({ requestId: randomUUID(), mode: 'queue', message: { content: [{ type: 'image', name: '图.png' }] } }), { code: 'not-supported' })
  await source.cancel()
  const sent = link.calls.filter(call => call.method === 'sessions.prompt' || call.method === 'sessions.cancel')
  assert.deepEqual(sent[0], { method: 'sessions.prompt', sub: undefined, params: { sessionId: 's_1', requestId, mode: 'queue', parts: [{ type: 'text', text: '第一句' }] } })
  assert.equal(sent[1].params.mode, 'interrupt')
  assert.deepEqual(sent[2], { method: 'sessions.cancel', sub: undefined, params: { sessionId: 's_1' } })
  await assert.rejects(source.prompt({ requestId: randomUUID(), mode: 'queue', message: { content: [] } }), { code: 'bad-request' })
})

const approvalItem = (over = {}) => ({ id: 'ap_1', sessionId: 's_1', sessionTitle: '会话', callId: 'c_1', toolName: 'shell', category: 'command', title: '运行命令',
  reason: '会删除文件', detail: { text: 'rm -rf build/', truncated: false }, createdAt: 1, ...over })
const questionItem = (over = {}) => ({ id: 'q_4', sessionId: 's_1', sessionTitle: '会话', late: false, createdAt: 1, questions: [
  { id: 'q1', question: '参考文献用哪种格式？', detail: '', multiSelect: false, allowCustom: true, options: [{ id: 'o1', label: 'GB/T 7714', description: '国内学位论文常用' }, { id: 'o2', label: 'APA' }] },
  { id: 'q2', question: '第二问', detail: '', multiSelect: true, allowCustom: false, options: [{ id: 'o3', label: 'APA' }] },
], ...over })

test('mirror sessions never raise native approval or question waterfalls; approvals are answered from the settings page', async () => {
  const raised = []
  const approval = { async request(request) { raised.push(request); return 'allowed-once' } }
  const userQuestions = { async ask(request) { raised.push(request); return { answers: [] } } }
  let changes = 0
  const link = channel({ sessions: [summary('s_1')], approvals: [approvalItem()] })
  const { mirror } = host({ approval, userQuestions, onChange: () => { changes += 1 } })
  await mirror.start({ channel: link, host: HOST })
  await mirror.ready()
  // 被控桥接的代理挂在原生审批、提问瀑布最前面：镜像会话一旦经过它们，入站控制端就能看到并替另一台电脑回答。
  assert.deepEqual(raised, [], 'the native approval and question waterfalls are never used for mirror sessions')
  assert.deepEqual(mirror.pending().approvals, [{ id: 'ap_1', sessionId: 's_1', sessionTitle: '会话', createdAt: 1, category: 'command', toolName: 'shell', title: '运行命令', reason: '会删除文件', detail: 'rm -rf build/' }])
  assert.equal(changes > 0, true, 'the view is notified when something starts waiting')
  await mirror.decide('ap_1', 'allow-once')
  assert.deepEqual(link.calls.at(-1), { method: 'approvals.answer', sub: undefined, params: { id: 'ap_1', decision: 'allow-once' } })
  assert.deepEqual(mirror.pending().approvals, [])
  await assert.rejects(mirror.decide('ap_1', 'allow-once'), { code: 'approval-gone' })

  const approvalsSub = link.subFor('approvals.watch')
  for (const blocked of [{ desktopOnly: true }, { escalation: true }, { detail: { text: 'x', truncated: true } }]) {
    const item = approvalItem({ ...blocked, id: `ap_${blocked.desktopOnly ? 2 : blocked.escalation ? 3 : 4}` })
    link.calls.length = 0
    mirror.accept({ sub: approvalsSub, event: 'approval.add', data: item })
    await mirror.ready()
    assert.equal(raised.length, 0)
    assert.equal(typeof mirror.pending().approvals[0].block, 'string', `${item.id} is listed as reject-only`)
    await assert.rejects(mirror.decide(item.id, 'allow-once'), { code: 'approval-blocked' })
    assert.equal(link.calls.length, 0)
    await mirror.decide(item.id, 'reject')
    assert.deepEqual(link.calls.at(-1).params, { id: item.id, decision: 'reject' })
  }
})

test('an approval resolved on the target is withdrawn and a stale decision is refused', async () => {
  const link = channel({ sessions: [summary('s_1')] })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST })
  mirror.accept({ sub: link.subFor('approvals.watch'), event: 'approval.add', data: approvalItem() })
  await mirror.ready()
  assert.equal(mirror.pending().approvals.length, 1)
  mirror.accept({ sub: link.subFor('approvals.watch'), event: 'approval.resolved', data: { id: 'ap_1', outcome: 'allowed', by: 'desktop' } })
  await mirror.ready()
  assert.deepEqual(mirror.pending().approvals, [])
  await assert.rejects(mirror.decide('ap_1', 'reject'), { code: 'approval-gone' })
  assert.equal(link.calls.filter(call => call.method === 'approvals.answer').length, 0)
})

test('questions are answered from the settings page by option id; late and incomplete answers are refused', async () => {
  const asked = []
  const userQuestions = { async ask(request) { asked.push(request); return { answers: [] } } }
  const link = channel({ sessions: [summary('s_1')], questions: [questionItem()] })
  const { mirror } = host({ userQuestions })
  await mirror.start({ channel: link, host: HOST })
  await mirror.ready()
  assert.deepEqual(asked, [], 'the native question waterfall is never used')
  const listed = mirror.pending().questions
  assert.equal(listed.length, 1)
  assert.deepEqual(listed[0].questions[0].options, [{ id: 'o1', label: 'GB/T 7714', description: '国内学位论文常用' }, { id: 'o2', label: 'APA' }])
  assert.equal(listed[0].questions[1].multiSelect, true)
  await mirror.answer('q_4', [{ questionId: 'q1', selected: ['o1'], custom: '自己写的' }, { questionId: 'q2', selected: ['o3'] }])
  assert.deepEqual(link.calls.at(-1), { method: 'questions.answer', sub: undefined, params: { id: 'q_4', answers: [
    { questionId: 'q1', selected: ['o1'], custom: '自己写的' },
    { questionId: 'q2', selected: ['o3'] },
  ] } })
  assert.deepEqual(mirror.pending().questions, [])

  const questionsSub = link.subFor('questions.watch')
  link.calls.length = 0
  mirror.accept({ sub: questionsSub, event: 'question.update', data: questionItem({ id: 'q_5', late: true }) })
  await mirror.ready()
  assert.equal(mirror.pending().questions[0].late, true, 'a late question is listed as already answered')
  await assert.rejects(mirror.answer('q_5', [{ questionId: 'q1', selected: ['o2'] }, { questionId: 'q2', selected: ['o3'] }]), { code: 'question-late' })

  const third = channel({ sessions: [summary('s_1')], questions: [questionItem()] })
  const other = host({ userQuestions })
  await other.mirror.start({ channel: third, host: HOST })
  await assert.rejects(other.mirror.answer('q_4', [{ questionId: 'q1', selected: ['o2'] }]), { code: 'answer-incomplete' })
  await assert.rejects(other.mirror.answer('q_4', [{ questionId: 'q1', selected: ['o2'] }, { questionId: 'q2', selected: [] }]), { code: 'answer-incomplete' })
  assert.equal(third.calls.filter(call => call.method === 'questions.answer').length, 0, 'an incomplete answer batch is not sent')

  const plain = channel({ sessions: [summary('s_1')], questions: [questionItem({ id: 'q_6', questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] })] })
  const fourth = host()
  await fourth.mirror.start({ channel: plain, host: HOST })
  assert.deepEqual(fourth.mirror.pending().questions[0].questions[0].options, [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }], 'options without ids fall back to their labels')
  await fourth.mirror.answer('q_6', [{ questionId: 'q1', selected: ['B'] }])
  assert.deepEqual(plain.calls.at(-1).params.answers, [{ questionId: 'q1', selected: ['B'] }])
})

test('stop tears every mirror down, detaches the workspace and ignores later events', async () => {
  const approval = { async request(request) { return await new Promise(resolve => { request.signal.addEventListener('abort', () => resolve('cancelled'), { once: true }) }) } }
  const pending = { id: 'ap_1', sessionId: 's_1', sessionTitle: '会话', callId: 'c_1', toolName: 'shell', category: 'command', title: '运行命令',
    detail: { text: 'ls', truncated: false }, createdAt: 1 }
  const link = channel({ sessions: [summary('s_1'), summary('s_2')], approvals: [pending] })
  const { mirror, workspaces, published } = host({ approval })
  await mirror.start({ channel: link, host: HOST })
  await mirror.ready()
  await mirror.stop()
  assert.deepEqual(mirror.sessions, [])
  assert.deepEqual(mirror.pending(), { approvals: [], questions: [] })
  assert.equal(published.every(entry => entry.disposed), true)
  assert.deepEqual(workspaces.flatMap(entry => entry.detached).slice(-2).sort(), published.map(entry => entry.id).sort())
  link.calls.length = 0
  mirror.accept({ sub: link.subFor('sessions.open', 's_1'), event: 'item.add', data: item('i1', 1, 'assistant-message', { text: 'x', streaming: false }) })
  assert.equal(link.calls.length, 0)
  await mirror.stop()
})

test('a new session in the remote workspace is created on the target and mirrored back', async () => {
  const link = channel({ sessions: [], created: 's_new' })
  const { mirror, published } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  const pending = mirror.createBlankSession('w1')
  await mirror.ready()
  const created = link.calls.find(call => call.method === 'sessions.create')
  assert.equal(created.params.workspaceId, 'w1', 'the session is created in the target workspace')
  assert.match(created.params.requestId, /^[0-9a-f-]{36}$/)
  // 目标电脑推送新会话后，镜像发布完成，路由才拿到主控上的会话 id。
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s_new') })
  assert.deepEqual(await pending, { sessionId: mirrorSessionId(HOST.id, 's_new') })
  assert.equal(published.at(-1).id, mirrorSessionId(HOST.id, 's_new'))
  assert.equal(link.calls.some(call => call.method === 'sessions.prompt'), false)
})

test('provisional cwd upserts before and after creation never register a second local workspace', async () => {
  const workspaceId = 'cwd_RS0hx2JI5dacKT_J'
  const pending = Promise.withResolvers()
  const sessions = [summary('old')]
  const link = channel({ sessions, respond({ method }) {
    if (method === 'sessions.create') return pending.promise
  } })
  const { mirror, published, workspaces } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  await mirror.ready()
  const [original] = workspaces
  const creating = mirror.createBlankSession('w1')
  const event = { sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('new', { workspaceId }) }
  mirror.accept(event)
  await mirror.ready()
  assert.equal(workspaces.length, 1)
  assert.equal(published.length, 1, 'the immutable cwd is not assigned while ownership is provisional')
  sessions.push(event.data)
  pending.resolve({ sessionId: 'new' })
  const { sessionId } = await creating
  mirror.accept({ ...event, data: { ...event.data, title: 'new title', updatedAt: 5 } })
  mirror.accept({ sub: link.subFor('sessions.open', 'new'), event: 'session.summary', data: { ...event.data, title: 'updated title', updatedAt: 6 } })
  await mirror.ready()
  assert.equal(workspaces.length, 1)
  assert.equal(published.find(item => item.id === sessionId).cwd, original.path)
  assert.deepEqual(original.sessionIds, [sessionId, mirrorSessionId(HOST.id, 'old')])
  const current = mirror.status().sessions.find(item => item.id === 'new')
  assert.equal(current.workspaceId, 'w1')
  assert.equal(current.title, 'updated title')
  mirror.pause()
  const next = channel({ sessions: [summary('old'), summary('new', { workspaceId, updatedAt: 7 })] })
  await mirror.resume({ channel: next, hello: createHello, host: HOST })
  await mirror.ready()
  assert.equal(mirror.status().sessions.find(item => item.id === 'new').workspaceId, 'w1')
  assert.equal(workspaces.length, 1)
  assert.equal(published.length, 2)
})

test('reverse create replies match only their own sessions; unrelated cwd groups survive a rejected create', async () => {
  const workspaces = [{ id: 'w1', title: '同名', path: '/a' }, { id: 'w2', title: '同名', path: '/b' }]
  const first = Promise.withResolvers(), second = Promise.withResolvers(), refused = Promise.withResolvers()
  const pending = [first, second, refused]
  const sessions = []
  const link = channel({ sessions, workspaces, respond({ method }) {
    if (method === 'sessions.create') return pending.shift().promise
  } })
  const { mirror, workspaces: local, published } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  const a = mirror.createBlankSession('w1')
  const b = mirror.createBlankSession('w2')
  const rejected = mirror.createBlankSession('w1')
  for (const name of ['a', 'b', 'c']) {
    const workspaceId = `cwd_${name.repeat(16)}`
    workspaces.push({ id: workspaceId, title: name, path: `/${name}` })
    const data = summary(name, { workspaceId })
    sessions.push(data)
    mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data })
  }
  second.resolve({ sessionId: 'b' })
  const bResult = await b
  first.resolve({ sessionId: 'a' })
  const aResult = await a
  assert.equal(local.length, 2)
  refused.reject(new Error('refused'))
  await assert.rejects(rejected, /refused/)
  await mirror.ready()
  for (const [id, result] of [['w1', aResult], ['w2', bResult]]) {
    const target = local.find(workspace => mirror.remoteWorkspaceOf(workspace.id) === id)
    assert.deepEqual(target.sessionIds, [result.sessionId])
    assert.equal(published.find(item => item.id === result.sessionId).cwd, target.path)
  }
  assert.equal(local.length, 3)
  assert.deepEqual(local.find(workspace => mirror.remoteWorkspaceOf(workspace.id) === 'cwd_cccccccccccccccc').sessionIds, [mirrorSessionId(HOST.id, 'c')])
})

test('when the response comes first a delayed fallback summary never redirects the new conversation', async () => {
  const link = channel({ created: 'created' })
  const { mirror, workspaces } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  const { sessionId } = await mirror.createBlankSession('w1')
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('created', { workspaceId: 'cwd_0123456789ABCDEF', updatedAt: 3 }) })
  await mirror.ready()
  assert.equal(mirror.status().sessions[0].workspaceId, 'w1')
  assert.equal(workspaces.length, 1)
  assert.deepEqual(workspaces[0].sessionIds, [sessionId])
})

test('creating a remote session refuses when the target cannot create sessions', async () => {
  const link = channel({ sessions: [] })
  const { mirror } = host()
  await mirror.start({ channel: link, hello: workspaceHello, host: HOST })
  await mirror.ready()
  await assert.rejects(mirror.createBlankSession('w1'), /sessions.create/)
})

test('every remote workspace gets its own workspace named after the device and the workspace', async () => {
  const link = channel({ sessions: [summary('s_1'), summary('s_2', { workspaceId: 'w2' })],
    workspaces: [{ id: 'w1', title: '论文', path: '/workspace/thesis' }, { id: 'w2', title: '默认工作区', path: '/workspace/default' }] })
  const { mirror, workspaces, published } = host()
  await mirror.start({ channel: link, hello: workspaceHello, host: HOST })
  await mirror.ready()
  assert.equal(new Set(workspaces.map(entry => entry.path)).size, 2, 'each remote workspace has its own directory')
  for (const [remoteId, title, session] of [['w1', '实验室电脑-论文', 's_1'], ['w2', '实验室电脑-默认工作区', 's_2']]) {
    const workspace = workspaces.find(entry => entry.title === title)
    const id = mirrorSessionId(HOST.id, session)
    assert.deepEqual(workspace.attached, [id])
    assert.equal(published.find(entry => entry.id === id).cwd, workspace.path)
    assert.equal(mirror.remoteWorkspaceOf(workspace.id), remoteId)
  }
  assert.equal(mirror.remoteWorkspaceOf('not-a-workspace'), undefined)
})

test('a session in a workspace the target did not list gets its own workspace named by id', async () => {
  const link = channel({ sessions: [summary('s_1', { workspaceId: 'w9' })], workspaces: [{ id: 'w1', title: '论文', path: '/workspace/thesis' }] })
  const { mirror, workspaces } = host()
  await mirror.start({ channel: link, hello: workspaceHello, host: HOST })
  await mirror.ready()
  assert.deepEqual(workspaces.map(entry => entry.title), ['实验室电脑-论文', '实验室电脑-w9'])
  assert.equal(link.calls.filter(call => call.method === 'workspaces.list').length, 2, 'the workspace list is fetched again once for an unknown id')
})

test('an existing workspace keeps its identity and is retitled to the current naming', async () => {
  const first = host()
  await first.mirror.start({ channel: channel(), hello: workspaceHello, host: HOST })
  const [workspace] = first.workspaces
  workspace.title = '远程电脑：实验室电脑'
  const second = host({ registry: first.registry })
  await second.mirror.start({ channel: channel(), hello: workspaceHello, host: HOST })
  assert.equal(second.workspaces.length, 1, 'the same path is reused, not duplicated')
  assert.equal(second.workspaces[0], workspace)
  assert.equal(workspace.title, '实验室电脑-论文')
})

test('a new session is created in the requested remote workspace', async () => {
  const link = channel({ sessions: [], created: 's_new',
    workspaces: [{ id: 'w1', title: '论文', path: '/workspace/thesis' }, { id: 'w2', title: '默认工作区', path: '/workspace/default' }] })
  const { mirror } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  const pending = mirror.createBlankSession('w2')
  await mirror.ready()
  assert.equal(link.calls.find(call => call.method === 'sessions.create').params.workspaceId, 'w2')
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s_new', { workspaceId: 'w2' }) })
  assert.deepEqual(await pending, { sessionId: mirrorSessionId(HOST.id, 's_new') })
})

test('creating a remote session without a workspace is refused', async () => {
  const link = channel({ sessions: [] })
  const { mirror } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  await assert.rejects(mirror.createBlankSession(undefined), /remote workspace/)
  await assert.rejects(mirror.createBlankSession(''), /remote workspace/)
})

test('the official new-session button creates a blank session on the target without sending anything', async () => {
  const link = channel({ sessions: [], created: 's_new' })
  const { mirror, published } = host()
  await mirror.start({ channel: link, hello: createHello, host: HOST })
  const pending = mirror.createBlankSession('w1')
  await mirror.ready()
  assert.equal(link.calls.find(call => call.method === 'sessions.create').params.workspaceId, 'w1')
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s_new') })
  assert.deepEqual(await pending, { sessionId: mirrorSessionId(HOST.id, 's_new') })
  assert.equal(published.at(-1).id, mirrorSessionId(HOST.id, 's_new'))
  assert.equal(link.calls.some(call => call.method === 'sessions.prompt'), false, 'a blank session is created without a first message')
})

test('creating a blank session without a connection is refused', async () => {
  const { mirror } = host()
  await assert.rejects(mirror.createBlankSession('w1'), /not connected/)
})

test('disconnecting while a mirror publish is still pending tears the session down once it lands', async () => {
  const gate = gatedPublisher()
  const link = channel()
  const { mirror, workspaces } = host({ publish: gate.publish })
  await mirror.start({ channel: link, hello: workspaceHello, host: HOST })
  await mirror.ready()
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s_1') })
  await gate.entered
  const stopping = mirror.stop()
  const completion = stopping.then(() => assert.equal(gate.published[0]?.disposed, true, 'disconnect waits for the publish that is already under way'))
  gate.release()
  await completion
  assert.equal(gate.published.length, 1)
  assert.equal(gate.published[0].disposed, true, 'the session published after the disconnect is torn down')
  assert.equal(gate.published[0].disposeCalls, 1, 'torn down exactly once')
  assert.deepEqual(mirror.sessions, [])
  assert.deepEqual(workspaces[0].sessionIds, [])
})

test('a session removed while its mirror publish is pending is torn down once the publish lands', async () => {
  const gate = gatedPublisher()
  const link = channel()
  const { mirror, workspaces } = host({ publish: gate.publish })
  await mirror.start({ channel: link, hello: workspaceHello, host: HOST })
  await mirror.ready()
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s_1') })
  await gate.entered
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.remove', data: { id: 's_1' } })
  assert.equal(gate.published.length, 0, 'the publish is still pending')
  gate.release()
  await mirror.ready()
  assert.equal(gate.published[0].disposed, true, 'the published session is torn down after the publish lands')
  assert.equal(gate.published[0].disposeCalls, 1, 'torn down exactly once')
  assert.deepEqual(mirror.sessions, [])
  assert.deepEqual(workspaces[0].sessionIds, [])
})

test('upserts during publication win over stale open snapshots; frames in the response batch follow history', async () => {
  const gate = gatedPublisher()
  const { mirror, renamed } = host({ publish: gate.publish })
  const link = channel({ sessions: [summary('s')], items: { s: [item('initial', 1, 'assistant-message', { text: '', streaming: true })] },
    afterResult({ method, sub }) {
      if (method !== 'sessions.open') return
      mirror.accept({ sub, event: 'item.delta', data: { id: 'initial', n: 0, append: 'delta' } })
      mirror.accept({ sub, event: 'item.add', data: item('newer', 2, 'notice', { text: 'notice' }) })
      mirror.accept({ sub, event: 'session.summary', data: summary('other', { title: 'wrong session' }) })
    },
  })
  const starting = mirror.start({ channel: link, host: HOST })
  await gate.entered
  const sub = link.subFor('sessions.watch')
  for (const title of ['middle', 'latest']) mirror.accept({ sub, event: 'session.upsert', data: summary('s', { title, state: 'waiting', model: { id: 'new', label: 'New' } }) })
  gate.release()
  await starting
  const [{ agent }] = gate.published
  assert.equal(agent.running, true)
  assert.equal(agent.ended, 0)
  assert.equal(agent.model.label, 'New')
  assert.deepEqual(renamed.map(value => value.title), ['latest'])
  assert.deepEqual(agent.items.map(value => value.id), ['initial', 'newer'])
  assert.deepEqual((await mirror.page('s')).items.map(value => value.text), ['delta', 'notice'])
})

test('paginated listing cannot revive a removed session or overwrite a concurrent list update', async () => {
  const { mirror } = host()
  const link = channel({
    respond({ method, params }) {
      if (method !== 'sessions.list') return
      if (!params.cursor) return { items: [summary('removed')], nextCursor: 'next' }
      const sub = link.subFor('sessions.watch')
      mirror.accept({ sub, event: 'session.remove', data: { id: 'removed' } })
      mirror.accept({ sub, event: 'session.upsert', data: summary('retained', { updatedAt: 9, title: 'fresh' }) })
      return { items: [summary('retained')] }
    },
  })
  await mirror.start({ channel: link, host: HOST })
  assert.deepEqual(mirror.sessions, ['retained'])
  assert.equal(mirror.status().sessions[0].title, 'fresh')
})

test('a retired in-flight open releases its late subscription without affecting a republished id', async () => {
  const entered = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  let old
  const link = channel({ respond({ method, sub }, result) {
    if (method === 'sessions.open' && !old) {
      old = sub
      entered.resolve()
      return unblock.promise.then(result)
    }
  } })
  const { mirror, published, workspaces } = host()
  await mirror.start({ channel: link, host: HOST })
  const sub = link.subFor('sessions.watch')
  const add = { sub, event: 'session.upsert', data: summary('s') }
  mirror.accept(add)
  await entered.promise
  mirror.accept({ sub, event: 'session.remove', data: { id: 's' } })
  mirror.accept(add)
  await mirror.openSession('s')
  unblock.resolve()
  await mirror.ready()
  mirror.accept({ sub: old, event: 'item.add', data: item('late', 1, 'notice') })
  assert.equal(published[0].disposed, true)
  assert.deepEqual(published[1].agent.items, [])
  assert.deepEqual(workspaces[0].sessionIds, [published[1].id])
  assert.deepEqual(link.calls.filter(call => call.method === 'unsubscribe').map(call => call.params.sub), [old])
  assert.equal(mirror.status().subscriptions, 4)
})

test('bounded startup publishes active sessions first, exposes pending work early and recovers optional watch failures', async () => {
  const four = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const sessions = Array.from({ length: 8 }, (_, i) => summary(`s_${i}`, { updatedAt: i }))
  let failQuestions = true
  let active = 0
  const link = channel({ sessions, approvals: [approvalItem()], questions: [questionItem()], respond({ method }, result) {
    if (method === 'questions.watch' && failQuestions) throw new Error('unavailable')
    if (method !== 'sessions.open') return
    if (++active === 4) four.resolve()
    return unblock.promise.then(result)
  } })
  const { mirror } = host()
  const starting = mirror.start({ channel: link, host: HOST })
  await four.promise
  assert.equal(active, 4)
  assert.equal(mirror.pending().approvals[0].id, 'ap_1')
  assert.equal(link.calls.find(call => call.method === 'sessions.open').params.sessionId, 's_1')
  assert.equal(mirror.status().state, 'syncing')
  unblock.resolve()
  await starting
  await mirror.ready()
  assert.equal(mirror.status().loaded, sessions.length)
  assert.equal(mirror.status().state, 'partial')
  failQuestions = false
  await mirror.retrySync()
  assert.equal(mirror.status().state, 'ready')
  assert.equal(mirror.pending().questions[0].id, 'q_4')
  assert.equal(link.calls.filter(call => call.method === 'sessions.open').length, sessions.length)
})

test('a basic target omits optional requests; prompt length and cancel obey negotiated limits', async () => {
  const { mirror, published } = host()
  const link = channel({ sessions: [summary('s')] })
  await mirror.start({ channel: link, host: HOST, hello: { capabilities: basic, maxPromptChars: 1 } })
  const { source } = published[0]
  await assert.rejects(source.cancel(), { code: 'capability-missing' })
  await assert.rejects(source.prompt({ requestId: randomUUID(), mode: 'queue', message: { content: [{ type: 'text', text: '中文' }] } }), { code: 'too-large' })
  await assert.rejects(mirror.search('s'), { code: 'capability-missing' })
  assert.deepEqual(link.calls.map(call => call.method), ['sessions.watch', 'sessions.list', 'sessions.open'])
  const other = host()
  await assert.rejects(other.mirror.start({ channel: link, host: HOST, hello: { capabilities: basic.slice(1) } }), /sessions.list/)
})

test('sub.end withdraws untrusted pending items, reestablishes watches and reopens content without duplicate publication', async () => {
  const approvals = [approvalItem()]
  const questions = [questionItem()]
  const sessions = [summary('s_1')]
  const link = channel({ sessions, approvals, questions })
  const { mirror, published } = host()
  await mirror.start({ channel: link, host: HOST })
  const end = (method, reason = 'shutdown') => mirror.accept({ sub: link.subFor(method), event: 'sub.end', data: { reason } })
  approvals.length = questions.length = 0
  end('approvals.watch')
  end('questions.watch')
  end('sessions.open')
  end('sessions.watch')
  assert.equal(published[0].agent.paused, true)
  assert.deepEqual(mirror.pending(), { approvals: [], questions: [] })
  await assert.rejects(mirror.decide('ap_1', 'allow-once'), { code: 'approval-gone' })
  await assert.rejects(mirror.answer('q_4', []), { code: 'question-gone' })
  await mirror.ready()
  assert.equal(mirror.status().subscriptions, 4)
  assert.equal(mirror.status().state, 'ready')
  assert.equal(published.length, 1)
  assert.equal(published[0].agent.paused, false)
  end('sessions.open', 'removed')
  await mirror.ready()
  assert.deepEqual(mirror.sessions, [])
  assert.equal(published[0].disposed, true)
  assert.equal(link.calls.some(call => call.method === 'unsubscribe'), false)
  await mirror.stop()
  assert.equal(link.calls.filter(call => call.method === 'unsubscribe').length, 3)
  assert.equal(link.calls.some(call => call.method === 'sessions.cancel'), false)
})

test('capacity keeps selection, running and pending work; evictions unsubscribe and deletions refill from the index', async () => {
  const sessions = Array.from({ length: 20 }, (_, i) => summary(`s_${i}`, { updatedAt: i + 1, state: i === 0 ? 'running' : 'idle' }))
  const link = channel({ sessions, approvals: [approvalItem()] })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST })
  await mirror.ready()
  mirror.onOpen(mirrorSessionId(HOST.id, 's_2'))
  const sub = link.subFor('sessions.watch')
  const evicted = link.subFor('sessions.open', 's_3')
  for (let i = 20; i < 42; i++) {
    mirror.accept({ sub, event: 'session.upsert', data: summary(`s_${i}`, { updatedAt: i + 1 }) })
    await mirror.ready()
    assert.equal(mirror.status().subscriptions, 23)
    assert.equal(mirror.status().loaded, 20)
    for (const id of ['s_0', 's_1', 's_2', `s_${i}`]) assert.ok(mirror.sessions.includes(id))
  }
  assert.equal(link.calls.find(call => call.method === 'unsubscribe').params.sub, evicted)
  assert.equal(link.calls.filter(call => call.method === 'unsubscribe').length, 22)
  mirror.accept({ sub, event: 'session.remove', data: { id: 's_41' } })
  await mirror.ready()
  assert.ok(mirror.sessions.includes('s_24'))
  assert.equal(mirror.status().loaded, 20)
})

test('target model selection requires negotiation, catalog membership and an idle target', async () => {
  const link = channel({ sessions: [summary('s')], respond({ method }) {
    if (method === 'models.list') return { items: [{ id: 'school/test', label: 'Test' }] }
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: { capabilities: [...basic, 'models.select'] } })
  await assert.rejects(mirror.selectModel('s', 'school/test'), { code: 'bad-request' })
  assert.deepEqual(await mirror.models(), [{ id: 'school/test', label: 'Test' }])
  await assert.rejects(mirror.selectModel('s', 'unknown'), { code: 'bad-request' })
  await mirror.selectModel('s', 'school/test')
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s', { state: 'running' }) })
  await assert.rejects(mirror.selectModel('s', 'school/test'), { code: 'busy' })
  assert.deepEqual(link.calls.filter(call => call.method === 'sessions.setModel').map(call => call.params), [{ sessionId: 's', modelId: 'school/test' }])
})

test('an explicit retry after a lost create response reuses the original idempotency key', async () => {
  const keys = []
  const link = channel({ respond({ method, params }) {
    if (method !== 'sessions.create') return
    keys.push(params.requestId)
    if (keys.length === 1) throw Object.assign(new Error('lost response'), { uncertain: true })
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: createHello })
  await assert.rejects(mirror.createBlankSession('w1'), /lost response/)
  await mirror.createBlankSession('w1')
  assert.deepEqual(keys, [keys[0], keys[0]])
  assert.equal(mirror.status().loaded, 1)
})

test('uncertain creation holds only its early cwd candidates until a registered owner arrives or a retry succeeds', async () => {
  const { mirror, workspaces } = host()
  const requests = []
  const update = (id, workspaceId) => mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary(id, { workspaceId }) })
  const link = channel({ respond({ method, params }) {
    if (method !== 'sessions.create') return
    requests.push(params.requestId)
    if (requests.length === 1) {
      update('s_new', 'cwd_abcdefghijklmnop')
      update('registered', 'cwd_qrstuvwxyz123456')
      throw Object.assign(new Error('lost'), { uncertain: true })
    }
    if (requests.length === 2) throw Object.assign(new Error('running'), { code: 'rate-limited' })
  } })
  await mirror.start({ channel: link, host: HOST, hello: createHello })
  await assert.rejects(mirror.createBlankSession('w1'), /lost/)
  await assert.rejects(mirror.openSession('s_new'), { code: 'busy' })
  update('registered', 'w1')
  update('unrelated', 'cwd_0123456789abcdef')
  await mirror.ready()
  assert.deepEqual(mirror.sessions.sort(), ['registered', 'unrelated'])
  await assert.rejects(mirror.createBlankSession('w1'), { code: 'rate-limited' })
  await mirror.ready()
  assert.equal(workspaces.length, 2)
  const created = await mirror.createBlankSession('w1')
  assert.deepEqual(requests, [requests[0], requests[0], requests[0]])
  assert.ok(workspaces[0].sessionIds.includes(created.sessionId))
  assert.equal(workspaces.length, 2)
})

test('an upsert first seen after timeout is rebound before retry returns the confirmed session', async () => {
  const { mirror, workspaces, published } = host()
  let lost = true
  const link = channel({ respond({ method }) {
    if (method === 'sessions.create' && lost) {
      lost = false
      throw Object.assign(new Error('lost'), { uncertain: true })
    }
  } })
  await mirror.start({ channel: link, host: HOST, hello: createHello })
  await assert.rejects(mirror.createBlankSession('w1'), /lost/)
  const directory = summary('s_new', { workspaceId: 'cwd_abcdefghijklmnop' })
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: directory })
  await mirror.ready()
  const [original, fallback] = workspaces
  assert.deepEqual(fallback.sessionIds, [published[0].id])
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s_new', { workspaceId: 'w1', updatedAt: 3 }) })
  const result = await mirror.createBlankSession('w1')
  assert.equal(published[0].disposed, true)
  assert.equal(published[1].cwd, original.path)
  assert.deepEqual(original.sessionIds, [result.sessionId])
  assert.deepEqual(fallback.sessionIds, [])
  assert.equal(mirror.status().sessions[0].workspaceId, 'w1')
})

test('creation does not evict on rejection; a lost upsert and a failed first open reuse the confirmed session', async () => {
  const sessions = Array.from({ length: 20 }, (_, i) => summary(`s_${i}`, { updatedAt: i }))
  let rejectCreate = true
  let rejectOpen = true
  const link = channel({ sessions, respond({ method, params }) {
    if (method === 'sessions.create' && rejectCreate) throw new Error('refused')
    if (method === 'sessions.open' && params.sessionId === 's_new' && rejectOpen) throw new Error('retry me')
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: createHello })
  await mirror.ready()
  const before = mirror.sessions
  await assert.rejects(mirror.createBlankSession('w1'), /refused/)
  assert.deepEqual(mirror.sessions, before)
  assert.ok(!link.calls.some(call => call.method === 'unsubscribe'))
  rejectCreate = false
  await assert.rejects(mirror.createBlankSession('w1'), { code: 'session-created-sync-pending' })
  rejectOpen = false
  assert.deepEqual(await mirror.createBlankSession('w1'), { sessionId: mirrorSessionId(HOST.id, 's_new') })
  assert.equal(link.calls.filter(call => call.method === 'sessions.create').length, 2)
  assert.equal(mirror.status().loaded, 20)
})

test('questions require the current exact ids and options, skip blank custom text and deduplicate multi-select', async () => {
  const link = channel({ sessions: [summary('s_1')], questions: [questionItem()], approvals: [approvalItem({ detail: { text: '   ', truncated: false } })] })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST })
  await assert.rejects(mirror.decide('ap_1', 'allow-once'), { code: 'approval-blocked' })
  const a = { questionId: 'q1', selected: ['o1'] }
  const b = { questionId: 'q2', selected: ['o3'] }
  for (const answers of [
    [a, { ...b, questionId: 'q3' }], [a, a], [{ ...a, selected: ['o1', 'o2'] }, b], [a, { ...b, selected: ['o1'] }],
    [a, { ...b, custom: 'forbidden' }], [{ ...a, selected: [], custom: '   ' }, b], [{ ...a, selected: ['bogus'] }, b],
  ]) await assert.rejects(mirror.answer('q_4', answers), { code: 'answer-incomplete' })
  assert.ok(!link.calls.some(call => call.method.endsWith('.answer')))
  const sub = link.subFor('questions.watch')
  const next = questionItem()
  next.questions[0].options = [{ id: '__proto__', label: 'x' }]
  mirror.accept({ sub, event: 'question.update', data: next })
  await assert.rejects(mirror.answer('q_4', [a, b]), { code: 'answer-incomplete' })
  const changed = { ...a, selected: ['__proto__'] }
  await mirror.answer('q_4', [{ ...changed, custom: '   ' }, { ...b, selected: ['o3', 'o3'] }])
  assert.deepEqual(link.calls.at(-1).params.answers, [changed, b])
  mirror.accept({ sub, event: 'question.add', data: questionItem({ sessionId: 'unknown' }) })
  assert.deepEqual(mirror.pending().questions, [])
})

test('search authorizes on-demand open; pages are read-only and images must originate in that session', async () => {
  const image = { type: 'image', attachmentId: 'photo', name: 'a.png' }
  const photo = item('img', 1, 'user-message', { parts: [image] })
  const recent = item('answer', 2, 'assistant-message', { text: 'recent', streaming: false })
  const found = summary('special')
  const link = channel({ sessions: [summary('s')], respond({ method, params }, result) {
    if (method === 'sessions.search') return { items: [found] }
    if (method === 'sessions.open' && params.sessionId === 'special') return { ...result(), items: [recent], hasMore: true }
    if (method === 'sessions.page') return { items: [photo, recent], hasMore: false }
  } })
  const downloads = []
  link.download = async (id, variant) => {
    downloads.push([id, variant])
    const body = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    return { body, width: 1, height: 1, mediaType: 'image/png', size: body.length }
  }
  const hello = { capabilities: [...basic, 'sessions.search', 'attachments.image'], maxAttachmentBytes: 1024 }
  const { mirror, published } = host({ historyLimit: 1 })
  await mirror.start({ channel: link, host: HOST, hello })
  await assert.rejects(mirror.openSession('special'), { code: 'not-found' })
  const matches = await mirror.search('special')
  assert.equal(matches[0].id, 'special')
  assert.equal(published.length, 1)
  await mirror.openSession('special')
  await assert.rejects(mirror.image('special', 'photo', 'thumb'), { code: 'attachment-unavailable' })
  const page = await mirror.page('special')
  assert.equal(page.hasMore, true)
  assert.deepEqual(page.items.map(value => value.seq), [2])
  const older = await mirror.page('special', 2)
  assert.deepEqual(older.items.map(value => value.seq), [1])
  assert.equal(older.items[0].images[0].attachmentId, 'photo')
  assert.deepEqual(link.calls.at(-1).params, { sessionId: 'special', beforeSeq: 2, limit: 1 })
  assert.deepEqual(published[1].agent.items, [recent])
  await assert.rejects(mirror.image('s', 'photo', 'full'), { code: 'attachment-unavailable' })
  assert.deepEqual(downloads, [])
  const preview = await mirror.image('special', 'photo', 'thumb')
  assert.equal(preview.mediaType, 'image/png')
  assert.deepEqual(downloads, [['photo', 'thumb']])
  mirror.accept({ sub: link.subFor('sessions.open', 'special'), event: 'item.update', data: { ...photo, rev: 2, parts: [] } })
  await assert.rejects(mirror.image('special', 'photo', 'full'), { code: 'attachment-unavailable' })
})

test('a same-identity reconnect resumes unfinished items, ignores old routes and repairs gaps with authoritative text', async () => {
  const sessions = [summary('s', { state: 'running' })]
  const initial = item('a', 3, 'assistant-message', { text: 'a', streaming: true })
  const first = channel({ sessions, items: { s: [initial] } })
  const { mirror, published } = host()
  await mirror.start({ channel: first, host: HOST })
  const old = first.subFor('sessions.open')
  const delta = (n, append) => ({ sub: old, event: 'item.delta', data: { id: 'a', n, append } })
  mirror.accept(delta(0, 'b'))
  mirror.accept(delta(0, 'duplicate'))
  mirror.accept(delta(2, 'gap'))
  mirror.accept(delta(1, 'late'))
  assert.equal((await mirror.page('s')).items[0].text, 'ab')
  mirror.pause()
  assert.equal(mirror.status().state, 'paused')
  assert.equal(mirror.status().subscriptions, 0)
  await assert.rejects(published[0].source.cancel(), { code: 'not-connected' })
  const next = channel({ sessions, respond({ method, sub }) {
    if (method === 'sessions.open') return { sub, summary: sessions[0], mode: 'delta', items: [{ ...initial, rev: 2, text: 'repaired' }] }
  } })
  await mirror.resume({ channel: next, host: HOST })
  assert.deepEqual(next.calls.find(call => call.method === 'sessions.open').params, { sessionId: 's', sinceSeq: 3, refresh: ['a'], limit: 1 })
  assert.equal(published.length, 1)
  assert.equal(published[0].agent.turns, 1)
  assert.equal(published[0].agent.ended, 0)
  mirror.accept(delta(0, 'stale'), first)
  const sub = next.subFor('sessions.open')
  mirror.accept({ ...delta(0, '!'), sub }, next)
  assert.equal((await mirror.page('s')).items[0].text, 'repaired!')
  mirror.accept({ sub, event: 'item.update', data: initial })
  assert.equal(published[0].agent.items.length, 2)
  mirror.pause()
  await assert.rejects(mirror.resume({ channel: first, host: { ...HOST, namespace: 'different-account' } }), { code: 'not-connected' })
  assert.equal(published[0].disposed, true)
})

test('a real agent claims a generated request id exactly once and continues the same turn across reconnect', async () => {
  const ctx = new Context()
  const get = ctx.get.bind(ctx)
  const appends = []
  const ownership = []
  const registered = []
  const services = {
    workspaceRegistry: registry(),
    sessions: {
      prepare: id => ({ id, append(type, data) { appends.push({ type, data }); return { seq: appends.length - 1 } } }),
      enter: () => () => {}, announce() {},
    },
    agents: { register(agent) { registered.push(agent); return () => registered.splice(registered.indexOf(agent), 1) } },
  }
  ctx.get = name => Object.hasOwn(services, name) ? services[name] : get(name)
  const mirror = new MirrorHost(ctx, { directory: root, onOwnership: (id, owned) => ownership.push([id, owned]) })
  mirrors.add(mirror)
  const sent = Promise.withResolvers()
  const sessions = [summary('s')]
  const first = channel({ sessions, respond({ method, params }) { if (method === 'sessions.prompt') sent.resolve(params) } })
  const scoped = { ...HOST, namespace: 'account-host' }
  await mirror.start({ channel: first, host: scoped })
  const [agent] = registered
  const message = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }
  agent.followup(message)
  const { requestId, parts } = await sent.promise
  assert.match(requestId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
  const sub = first.subFor('sessions.open')
  const receipt = item('u', 1, 'user-message', { from: 'this-device', requestId, parts })
  for (const event of ['item.add', 'item.update']) mirror.accept({ sub, event, data: receipt })
  const running = summary('s', { state: 'running' })
  mirror.accept({ sub, event: 'session.summary', data: running })
  const answer = item('a', 2, 'assistant-message', { text: 'before', streaming: true })
  mirror.accept({ sub, event: 'item.add', data: answer })
  mirror.pause()
  const next = channel({ sessions, respond({ method, sub }) {
    if (method === 'sessions.open') return { sub, summary: sessions[0], mode: 'delta', items: [{ ...answer, rev: 2, text: 'after', streaming: false }] }
  } })
  await mirror.resume({ channel: next, host: scoped })
  assert.deepEqual(appends.filter(event => event.type === 'user/message').map(event => event.data.id), [message.id])
  assert.equal(agent.inbox.hasPending, false)
  assert.deepEqual(appends.filter(event => event.type.startsWith('turn/')).map(event => event.type), ['turn/start', 'turn/end'])
  assert.deepEqual(appends.filter(event => event.type === 'assistant/message').map(event => event.data.message.content[0].text), ['after'])
  assert.equal(registered.length, 1)
  await mirror.stop()
  const id = mirrorSessionId(scoped.namespace, 's')
  assert.deepEqual(ownership, [[id, true], [id, false]])
  assert.deepEqual(registered, [])
})

test('the first page is usable before a slow archive cursor and a stalled peer mirror finish', async () => {
  const archive = Promise.withResolvers()
  const stalled = Promise.withResolvers()
  const sessions = [summary('fast'), summary('slow')]
  const link = channel({ sessions, respond({ method, params }, response) {
    if (method === 'sessions.list') return params.cursor ? archive.promise : { items: sessions, nextCursor: 'page-2' }
    if (method === 'sessions.open' && params.sessionId === 'slow') return stalled.promise.then(response)
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST })
  assert.equal(mirror.status().loaded, 1)
  assert.equal(mirror.status().state, 'syncing')
  assert.deepEqual(await mirror.openSession('fast'), { sessionId: mirrorSessionId(HOST.id, 'fast') })
  archive.resolve({ items: [summary('page-two')] })
  stalled.resolve()
  await mirror.ready()
  assert.equal(mirror.status().loaded, 3)
  assert.equal(mirror.status().state, 'ready')
})

test('simultaneous creates join early upserts and still open a response-only session at capacity', async () => {
  const sessions = Array.from({ length: 20 }, (_, i) => summary(`s_${i}`, { updatedAt: i }))
  const responses = [Promise.withResolvers(), Promise.withResolvers()]
  let creates = 0
  const link = channel({ sessions, respond({ method }) {
    if (method === 'sessions.create') return responses[creates++].promise
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: createHello })
  await mirror.ready()
  const one = mirror.createBlankSession('w1')
  const two = mirror.createBlankSession('w1')
  const early = summary('early', { updatedAt: 30 })
  sessions.push(early, summary('late', { updatedAt: 31 }))
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: early })
  responses[1].resolve({ sessionId: 'late' })
  responses[0].resolve({ sessionId: 'early' })
  assert.deepEqual(await Promise.all([one, two]), ['early', 'late'].map(id => ({ sessionId: mirrorSessionId(HOST.id, id) })))
  await mirror.ready()
  assert.equal(mirror.status().subscriptions, 21)
  assert.equal(link.calls.filter(call => call.method === 'sessions.open' && call.params.sessionId === 'early').length, 1)
  assert.equal(link.calls.filter(call => call.method === 'unsubscribe').length, 2)
})

test('late successful opens on a stopped but usable link are unsubscribed; a dropped link is not used', async () => {
  for (const dropped of [false, true]) {
    const entered = Promise.withResolvers()
    const pending = Promise.withResolvers()
    const completed = Promise.withResolvers()
    const link = channel({ respond({ method }, response) {
      if (method === 'sessions.open') { entered.resolve(); return pending.promise.then(response) }
    }, afterResult({ method }) { if (method === 'sessions.open') completed.resolve() } })
    const { mirror } = host()
    await mirror.start({ channel: link, host: HOST })
    mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary('s') })
    await entered.promise
    if (dropped) mirror.pause()
    await mirror.stop()
    pending.resolve()
    await completed.promise
    const released = link.calls.filter(call => call.method === 'unsubscribe').map(call => call.params.sub)
    assert.equal(released.includes(link.subFor('sessions.open')), !dropped)
    assert.equal(released.length, dropped ? 0 : 4)
  }
})

test('workspace relists coalesce consecutive unknown ids and synchronize later renames', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const workspaces = [{ id: 'w1', title: 'first' }]
  const link = channel({ workspaces })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: workspaceHello })
  const update = id => mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.upsert', data: summary(id, { workspaceId: id }) })
  const title = id => mirror.workspaces.find(entry => entry.remoteWorkspaceId === id)?.title
  workspaces.push({ id: 'w2', title: 'second' })
  update('w2')
  await mirror.ready()
  assert.equal(title('w2'), `${HOST.name}-second`)
  workspaces.push({ id: 'w3', title: 'third' }, { id: 'w4', title: 'fourth' })
  workspaces[0].title = 'renamed'
  update('w3')
  update('w4')
  await mirror.ready()
  t.mock.timers.tick(1_000)
  await mirror.ready()
  assert.equal(title('w1'), `${HOST.name}-renamed`)
  assert.equal(title('w3'), `${HOST.name}-third`)
  assert.equal(title('w4'), `${HOST.name}-fourth`)
  assert.equal(link.calls.filter(call => call.method === 'workspaces.list').length, 3)
})

test('a committed create interrupted during sync is reopened, not recreated, after recovery', async () => {
  const entered = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const first = channel({ respond({ method }, response) {
    if (method === 'sessions.open') { entered.resolve(); return pending.promise.then(response) }
  } })
  const { mirror } = host()
  await mirror.start({ channel: first, host: HOST, hello: createHello })
  const creating = mirror.createBlankSession('w1')
  await entered.promise
  mirror.pause()
  pending.resolve()
  await assert.rejects(creating, { code: 'not-connected' })
  const next = channel({ sessions: [summary('s_new')] })
  await mirror.resume({ channel: next, host: HOST, hello: createHello })
  assert.deepEqual(await mirror.createBlankSession('w1'), { sessionId: mirrorSessionId(HOST.id, 's_new') })
  assert.equal(next.calls.some(call => call.method === 'sessions.create'), false)
})

test('a single subscription buffers live events while older pages fill the snapshot in chronological order', async () => {
  const sessions = [summary('s')]
  const history = [1, 2, 3, 4, 5].map(seq => item(`i${seq}`, seq, 'notice', { text: `row ${seq}` }))
  const { mirror, published } = host({ historyLimit: 4 })
  let sent = false
  const link = channel({ sessions, respond({ method, params }, result) {
    if (method === 'sessions.open') return { ...result(), items: history.slice(-params.limit), hasMore: true }
    if (method !== 'sessions.page') return
    if (params.limit > 2) throw Object.assign(new Error('overflow'), { code: 'too-large' })
    if (!sent) {
      sent = true
      mirror.accept({ sub: link.subFor('sessions.open'), event: 'item.add', data: item('live', 6, 'notice', { text: 'live' }) })
    }
    return { items: history.filter(i => i.seq < params.beforeSeq).slice(-params.limit), hasMore: true }
  } })
  await mirror.start({ channel: link, host: HOST, hello: { capabilities: basic } })
  await mirror.ready()
  assert.deepEqual(published[0].agent.items.map(i => i.seq), [2, 3, 4, 5, 6])
  assert.deepEqual(link.calls.filter(c => c.method === 'sessions.open').map(c => c.params.limit), [1])
  assert.deepEqual((await mirror.page('s')).items.map(i => i.seq), [3, 4, 5, 6])
})

test('an oversized resume falls back to a single snapshot on the next transport, never a duplicate open', async () => {
  const sessions = [summary('s')]
  const { mirror } = host()
  const first = channel({ sessions, items: { s: [item('s1', 7, 'notice')] } })
  await mirror.start({ channel: first, host: HOST })
  mirror.pause()
  const second = channel({ sessions, respond({ method }) {
    if (method === 'sessions.open') throw Object.assign(new Error('large delta'), { code: 'too-large' })
  } })
  await mirror.resume({ channel: second, host: HOST })
  assert.deepEqual(second.calls.filter(call => call.method === 'sessions.open').map(c => c.params.sinceSeq), [7])
  mirror.pause()
  const third = channel({ sessions, items: { s: [item('s2', 8, 'notice')] } })
  await mirror.resume({ channel: third, host: HOST })
  assert.deepEqual(third.calls.filter(call => call.method === 'sessions.open').map(c => c.params), [{ sessionId: 's', limit: 1 }])
  assert.equal(mirror.status().state, 'ready')
})

test('an item gone between list and open does not poison sync or evict the next available mirror', async () => {
  const sessions = Array.from({ length: 21 }, (_, i) => summary(`s${i}`))
  const link = channel({ sessions, respond({ method, params }) {
    if (method === 'sessions.open' && params.sessionId === 's0') throw Object.assign(new Error('deleted'), { code: 'not-found' })
  } })
  const { mirror, published } = host()
  await mirror.start({ channel: link, host: HOST, hello: { capabilities: basic } })
  await mirror.ready()
  assert.equal(mirror.status().state, 'ready')
  assert.equal(mirror.status().loaded, 20)
  assert.equal(mirror.sessions.includes('s0'), false)
  assert.ok(mirror.sessions.includes('s20'))
  assert.equal(published.find(item => item.id === mirrorSessionId(HOST.id, 's0')).disposed, true)
  await assert.rejects(mirror.openSession('s0'), { code: 'not-found' })
})

test('oversized pages shrink without moving the cursor and an irreducible error is isolated and actionable', async () => {
  let fails = true
  const sessions = [summary('ok'), summary('oversize')]
  const link = channel({ sessions, respond({ method, params }) {
    if (method === 'sessions.list' && params.limit <= 100) return params.cursor ? { items: [sessions[1]] } : { items: [sessions[0]], nextCursor: 'next' }
    if (method === 'sessions.page' && params.limit <= 25) return { items: [item('old', 3, 'notice', { text: 'older' })], hasMore: false }
    if (method === 'sessions.list' || method === 'sessions.page' || method === 'sessions.open' && params.sessionId === 'oversize' && fails) {
      throw Object.assign(new Error('secret title and path'), { code: 'too-large' })
    }
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: { capabilities: basic } })
  await mirror.ready()
  assert.equal(mirror.status().state, 'partial')
  assert.equal(mirror.status().loaded, 1)
  assert.deepEqual(mirror.status().failures, [{ stage: 'sessions.open', code: 'too-large' }])
  assert.equal((await mirror.page('ok', 4)).items[0].text, 'older')
  assert.deepEqual(link.calls.filter(c => c.method === 'sessions.page').map(c => c.params.beforeSeq), [4, 4])
  fails = false
  await mirror.retrySync()
  assert.equal(mirror.status().state, 'ready')
  assert.equal(mirror.status().failures, undefined)
  assert.equal(link.calls.filter(c => c.method === 'sessions.open' && c.params.sessionId === 'ok').length, 1)
})

test('a non-size rejection is not retried automatically or shown with private target details', async () => {
  const link = channel({ sessions: [summary('s')], respond({ method }) {
    if (method === 'sessions.open') throw Object.assign(new Error('private /user/path'), { code: 'bad-request' })
  } })
  const { mirror } = host()
  await mirror.start({ channel: link, host: HOST, hello: { capabilities: basic } })
  await mirror.ready()
  assert.equal(link.calls.filter(call => call.method === 'sessions.open').length, 1)
  assert.deepEqual(mirror.status().failures, [{ stage: 'sessions.open', code: 'bad-request' }])
})

test('a failed listing is retried without leaking watches and a failed unsubscribe can be retried separately', async () => {
  let failedMethod = 'sessions.list'
  const link = channel({ sessions: [summary('s')], respond({ method }) {
    if (method === failedMethod) throw new Error('refused')
  } })
  const { mirror } = host()
  await assert.rejects(mirror.start({ channel: link, host: HOST }), { code: 'mirror-failed', syncFailure: { stage: 'sessions.list', code: 'internal' } })
  assert.equal(mirror.status().state, 'failed')
  failedMethod = 'unsubscribe'
  await mirror.retrySync()
  assert.equal(mirror.status().subscriptions, 4)
  assert.equal(link.calls.filter(call => call.method === 'approvals.watch').length, 1)
  mirror.accept({ sub: link.subFor('sessions.watch'), event: 'session.remove', data: { id: 's' } })
  await mirror.ready()
  assert.equal(mirror.status().state, 'partial')
  failedMethod = undefined
  await mirror.retrySync()
  assert.equal(mirror.status().state, 'ready')
  assert.equal(link.calls.filter(call => call.method === 'unsubscribe' && call.params.sub === link.subFor('sessions.open')).length, 2)
})

test('a symlink placeholder never reaches registry.create or changes an unrelated workspace title', async () => {
  const target = join(root, 'local')
  await mkdir(target)
  const path = join(root, mirrorSessionId(HOST.id, 'workspace-w1'))
  await symlink(target, path, 'junction')
  const store = registry()
  const existing = await store.create(target, 'Local')
  const { mirror, published } = host({ registry: store })
  await mirror.start({ channel: channel({ sessions: [summary('s')] }), host: HOST, hello: workspaceHello })
  await mirror.ready()
  assert.equal(mirror.status().state, 'failed')
  assert.deepEqual(published, [])
  assert.deepEqual(mirror.workspaces, [])
  assert.deepEqual(store.workspaces, [existing])
  assert.equal(existing.title, 'Local')
})

test('cleanup and reconnect serialize on the canonical path and removed registry records are never reused', async () => {
  const path = join(await realpath(root), mirrorSessionId(HOST.id, 'workspace-w1'))
  await mkdir(path)
  const store = registry()
  const old = await store.create(path, 'stale')
  const catalog = new MirrorWorkspaces(store, () => path, HOST.name)
  const gate = Promise.withResolvers()
  const removal = withWorkspaceLock(path, async () => { await gate.promise; store.workspaces.splice(0, 1) })
  const registration = catalog.ensure('w1')
  gate.resolve()
  await removal
  const current = await registration
  assert.notEqual(current, old)
  assert.equal(store.get(current.id), current)
  store.workspaces.splice(0, 1)
  assert.equal(catalog.remoteId(current.id), undefined)
  assert.notEqual(await catalog.ensure('w1'), current)
})
