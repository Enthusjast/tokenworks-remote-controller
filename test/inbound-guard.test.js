import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { guardInbound } from '../lib/inbound-guard.js'
import { createRemoteWorkspaces } from '../lib/remote-workspaces.js'
import { routeNewSession } from '../src/new-session.ts'

const REMOTE = 'remote-abc-s_1'
const LOCAL = 'session-local'
const owner = { ctx: { invocation: { peer: { principal: { kind: 'owner' } } } } }
const remotePeer = { ctx: { invocation: { peer: { principal: { kind: 'device', id: 'phone' } } } } }
const inProcess = { ctx: {} }

/** 方法都在原型上、和真实服务一样不依赖 this；包装器作为实例属性盖上去，卸载时删掉。 */
function makeServices() {
  const calls = []
  const record = name => (request, signal) => { calls.push([name, request, signal]); return { items: [{ sessionId: REMOTE }, { sessionId: LOCAL }] } }
  class FakeController {
    list(request, signal) { return record('list')(request, signal) }
    search(request, signal) { return record('search')(request, signal) }
    events(request, signal) { return record('events')(request, signal) }
    follow(request, signal) { return record('follow')(request, signal) }
    prompt(request, signal) { return record('prompt')(request, signal) }
    cancel(request, signal) { return record('cancel')(request, signal) }
    create(request, signal) { return record('create')(request, signal) }
    rename(request, signal) { return record('rename')(request, signal) }
  }
  for (const name of ['page', 'projections', 'observeProjections', 'observeEvent', 'selectModel', 'attachment', 'fork', 'state', 'observeState', 'wait', 'resolveAgent', 'updateQueue', 'control']) {
    FakeController.prototype[name] = record(name)
  }
  const records = [
    { id: 'w-remote', path: '/data/mirror/remote-abcdefgh1234-workspace-w1', title: 'remote' },
    { id: 'w-local', path: '/home/user/project', title: 'local' },
  ]
  const workspaceRegistry = { list: () => records, get: id => records.find(record => record.id === id) }
  const workspaceController = {
    async delete() { return { deleted: true } },
    async insertBefore() { return { workspaceIds: records.map(record => record.id) } },
    async pinSession() { return { pinnedSessionIds: [REMOTE, LOCAL] } },
    async *follow() {
      // 官方 WorkspaceFeed 在构造时捕获 registry，而不是从网关调用的接收者取 ctx。
      const items = workspaceRegistry.list().map(workspace => ({ ...workspace, workspaceId: workspace.id, sessionIds: [REMOTE, LOCAL] }))
      yield { type: 'baseline', value: { items, pinnedSessionIds: [REMOTE], archivedSessionIds: [LOCAL] } }
      yield { type: 'upsert', workspace: { workspaceId: records[0].id, path: records[0].path, sessionIds: [REMOTE] } }
      yield { type: 'order', workspaceIds: records.map(entry => entry.id) }
      yield { type: 'archived', archivedSessionIds: [REMOTE, LOCAL] }
      yield { type: 'pinned', pinnedSessionIds: [REMOTE] }
      yield { type: 'remove', workspaceId: records[0].id }
    },
  }
  return { calls, sessionController: new FakeController(), workspaceRegistry, workspaceController }
}

const guardWith = (services, options) => guardInbound({
  workspaceController: services.workspaceController,
  sessionController: services.sessionController,
  workspaceRegistry: services.workspaceRegistry,
  isRemoteSession: id => id === REMOTE,
  isRemoteCreate: async request => request?.workspaceId === 'w-remote',
  isRemotePath: path => typeof path === 'string' && path.startsWith('/data/mirror'),
  ...options,
})

test('the local desktop through the gateway sees every session and workspace', async () => {
  const services = makeServices()
  const dispose = guardWith(services)
  assert.deepEqual((await services.sessionController.list.call(owner, {})).items.map(item => item.sessionId), [REMOTE, LOCAL])
  assert.deepEqual(services.workspaceRegistry.list.call(owner).map(workspace => workspace.id), ['w-remote', 'w-local'])
  await services.sessionController.prompt.call(owner, { sessionId: REMOTE })
  await services.sessionController.create.call(owner, { workspaceId: 'w-local' })
  assert.deepEqual(services.calls.map(call => call[0]), ['list', 'prompt', 'create'])
  dispose()
})

test('an in-process caller (the controlled bridge) never sees remote mirror sessions', async () => {
  const services = makeServices()
  guardWith(services)
  assert.deepEqual((await services.sessionController.list.call(inProcess, {})).items.map(item => item.sessionId), [LOCAL])
  assert.deepEqual((await services.sessionController.search.call(inProcess, { query: 'x' })).items.map(item => item.sessionId), [LOCAL])
  assert.deepEqual(services.workspaceRegistry.list.call(inProcess).map(workspace => workspace.id), ['w-local'])
})

test('an in-process caller cannot operate a remote mirror session', async () => {
  const services = makeServices()
  guardWith(services)
  for (const [method, request] of [
    ['prompt', { sessionId: REMOTE }], ['cancel', { sessionId: REMOTE }], ['rename', { sessionId: REMOTE }],
    ['events', { address: { kind: 'session', sessionId: REMOTE } }], ['follow', { address: { kind: 'session', sessionId: REMOTE } }],
  ]) {
    // 拒绝是同步抛出的（原方法可能返回流而不是 Promise，包装器不能把它变成 Promise）。
    await assert.rejects(async () => services.sessionController[method].call(inProcess, request), error => error.code === 'session/not-found', method)
  }
  await assert.rejects(async () => services.sessionController.create.call(inProcess, { workspaceId: 'w-remote' }), error => error.code === 'session/remote-create-failed')
  // 本机会话照常可用。
  await services.sessionController.prompt.call(inProcess, { sessionId: LOCAL })
  await services.sessionController.create.call(inProcess, { workspaceId: 'w-local' })
  assert.deepEqual(services.calls.map(call => call[0]), ['prompt', 'create'])
})

test('a remote principal through the gateway is treated like an in-process caller', async () => {
  const services = makeServices()
  guardWith(services)
  assert.deepEqual((await services.sessionController.list.call(remotePeer, {})).items.map(item => item.sessionId), [LOCAL])
  await assert.rejects(async () => services.sessionController.prompt.call(remotePeer, { sessionId: REMOTE }), error => error.code === 'session/not-found')
})

test('disposing the guard restores the original methods', async () => {
  const services = makeServices()
  const original = services.sessionController.list
  const dispose = guardWith(services)
  assert.notEqual(services.sessionController.list, original)
  dispose()
  assert.equal(services.sessionController.list, original)
  assert.equal(Object.prototype.hasOwnProperty.call(services.sessionController, 'list'), false)
  assert.deepEqual((await services.sessionController.list.call(inProcess, {})).items.map(item => item.sessionId), [REMOTE, LOCAL])
})

test('DSH gateway dispatch retains owner identity through the Cordis proxy, but not an in-process or delegated call', async t => {
  const ctx = new Context()
  const registry = ctx.plugin(TypertRegistry)
  t.after(() => registry.dispose())
  await registry.inertia
  ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  const gateway = ctx.plugin(TypertGatewayService)
  t.after(() => gateway.dispose())
  await gateway.inertia
  const services = makeServices()
  const initializers = []
  class GatewaySessions extends TypertRemoteService {
    constructor(ctx) {
      super(ctx, 'sessionController', { namespace: 'session' })
      for (const initialize of initializers) initialize.call(this)
    }
    list(request, signal) { return services.sessionController.list(request, signal) }
    prompt(request) { return services.sessionController.prompt(request) }
  }
  for (const method of ['list', 'prompt']) {
    Remote(method)(GatewaySessions.prototype[method], {
      kind: 'method', name: method, static: false, private: false,
      addInitializer(initializer) { initializers.push(initializer) },
    })
  }
  for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(services.sessionController))) {
    if (method !== 'constructor' && !Object.hasOwn(GatewaySessions.prototype, method)) GatewaySessions.prototype[method] = services.sessionController[method]
  }
  const fiber = ctx.plugin(GatewaySessions)
  t.after(() => fiber.dispose())
  await fiber.inertia
  const sessionController = ctx.get('sessionController')
  const dispose = guardWith({ ...services, sessionController })
  t.after(dispose)
  const invoke = (kind, method, request) => ctx.get('typertGateway').invoke({
    namespace: 'session', method, args: { request },
    peer: { id: kind, ctx, principal: { kind }, signal: new AbortController().signal },
  })
  assert.deepEqual((await invoke('owner', 'list', {})).items.map(item => item.sessionId), [REMOTE, LOCAL])
  assert.deepEqual((await invoke('delegated', 'list', {})).items.map(item => item.sessionId), [LOCAL])
  assert.deepEqual((await sessionController.list({})).items.map(item => item.sessionId), [LOCAL])
  await invoke('owner', 'prompt', { sessionId: REMOTE })
  await assert.rejects(invoke('delegated', 'prompt', { sessionId: REMOTE }), { code: 'session/not-found' })
  dispose()
  assert.equal(Object.hasOwn(sessionController, 'list'), false)
})

test('a stale local shortcut cannot reuse or create a remote session even for the owner', async () => {
  const services = makeServices()
  const workspaces = createRemoteWorkspaces({ root: '/data/mirror', getMirrors: () => [], registry: () => services.workspaceRegistry, sessions: () => new Map() })
  const dispose = guardWith(services, { isRemoteCreate: async request => Boolean(await workspaces.resolve(request)) })
  const ui = { openWorkspace: workspaceId => services.sessionController.create.call(owner, { workspaceId }) }
  const restore = routeNewSession(ui, async () => assert.fail('local shortcut must not call the plugin'), undefined, () => true)
  await assert.rejects(ui.openWorkspace('w-remote'), { code: 'session/remote-create-failed' })
  await assert.rejects(services.sessionController.create.call(owner, { sessionId: REMOTE }), { code: 'session/remote-create-failed' })
  await assert.rejects(services.sessionController.create.call(remotePeer, { cwd: '/data/mirror/subdir' }), { code: 'session/remote-create-failed' })
  assert.deepEqual(services.calls, [])
  assert.deepEqual(workspaces.routes(), { local: ['w-local'], remote: ['w-remote'] })
  assert.deepEqual(workspaces.listInactive(), [{ id: 'w-remote', title: 'remote' }])
  restore()
  dispose()
})

test('the native search hasMore flag is not a cursor; explicit pages refill with a shrinking limit and sanitized totals', async () => {
  const services = makeServices()
  const calls = []
  const signal = new AbortController().signal
  services.sessionController.search = () => ({ items: [{ sessionId: REMOTE }], hasMore: true })
  services.sessionController.list = (request, cancellation) => {
    assert.equal(cancellation, signal)
    calls.push(request)
    const { cursor } = request
    if (!cursor) return { items: [{ sessionId: REMOTE }], nextCursor: 'one', total: 4 }
    if (cursor === 'one') return { items: [{ sessionId: 'a' }, { sessionId: REMOTE }], nextCursor: 'two', total: 4 }
    return { items: [{ sessionId: 'b' }], total: 4 }
  }
  guardWith(services)
  assert.deepEqual(await services.sessionController.search({ query: 'x' }), { items: [], hasMore: true })
  const result = await services.sessionController.list({ limit: 2 }, signal)
  assert.deepEqual(result, { items: [{ sessionId: 'a' }, { sessionId: 'b' }], total: 2 })
  assert.deepEqual(calls, [{ limit: 2 }, { limit: 2, cursor: 'one' }, { limit: 1, cursor: 'two' }])
  assert.deepEqual(await services.sessionController.list({ limit: 1 }, signal), { items: [{ sessionId: 'a' }], nextCursor: 'two' })
})

test('paging is cancellable and a repeated upstream cursor cannot spin forever', async () => {
  const services = makeServices()
  services.sessionController.list = () => ({ items: [{ sessionId: REMOTE }], nextCursor: 'loop' })
  guardWith(services)
  await assert.rejects(services.sessionController.list({}, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(services.sessionController.list({}), { code: 'session/invalid-cursor' })
})

test('control and workspace streams filter baselines and live changes without losing the native owner baseline', async () => {
  const services = makeServices()
  services.sessionController.control = async function* () {
    yield { type: 'baseline', value: { projections: { [REMOTE]: { hidden: true }, [LOCAL]: {} } } }
    yield { type: 'projection', sessionId: REMOTE }
    yield { type: 'projection', sessionId: LOCAL }
  }
  guardWith(services)
  const controls = await Array.fromAsync(services.sessionController.control.call(remotePeer))
  assert.deepEqual(controls, [{ type: 'baseline', value: { projections: { [LOCAL]: {} } } }, { type: 'projection', sessionId: LOCAL }])
  const [native, external] = await Promise.all([
    Array.fromAsync(services.workspaceController.follow.call(owner)), Array.fromAsync(services.workspaceController.follow.call(remotePeer)),
  ])
  assert.deepEqual(native[0].value.items.map(item => item.workspaceId), ['w-remote', 'w-local'])
  assert.deepEqual(external[0].value.items.map(item => item.workspaceId), ['w-local'])
  assert.deepEqual(external[0].value.items[0].sessionIds, [LOCAL])
  assert.deepEqual(external[0].value.pinnedSessionIds, [])
  assert.deepEqual(external.slice(1), [
    { type: 'order', workspaceIds: ['w-local'] }, { type: 'archived', archivedSessionIds: [LOCAL] }, { type: 'pinned', pinnedSessionIds: [] },
  ])
})

test('a foreign workspace mutation cannot target mirrors or disclose them in global responses', async () => {
  const services = makeServices()
  const { workspaceController } = services
  guardWith(services)
  await assert.rejects(workspaceController.delete.call(remotePeer, { workspaceId: 'w-remote' }), { code: 'workspace/not-found' })
  await assert.rejects(workspaceController.insertBefore({ workspaceId: 'w-local', beforeWorkspaceId: 'w-remote' }), { code: 'workspace/not-found' })
  await assert.rejects(workspaceController.pinSession({ sessionId: REMOTE }), { code: 'session/not-found' })
  assert.deepEqual(await workspaceController.insertBefore({ workspaceId: 'w-local' }), { workspaceIds: ['w-local'] })
  assert.deepEqual(await workspaceController.pinSession({ sessionId: LOCAL }), { pinnedSessionIds: [LOCAL] })
  assert.deepEqual(await workspaceController.pinSession.call(owner, { sessionId: REMOTE }), { pinnedSessionIds: [REMOTE, LOCAL] })
})
test('nested addresses, state, queue operations and live streams are guarded synchronously; only explicit owner activation selects a mirror', () => {
  const services = makeServices()
  const opened = []
  guardWith(services, { onOpen: id => opened.push(id) })
  for (const receiver of [remotePeer, inProcess, { ctx: { invocation: {} } }, { ctx: { invocation: { peer: {} } } }]) {
    for (const method of ['state', 'observeState', 'wait', 'observeProjections', 'updateQueue', 'attachment', 'fork']) {
      assert.throws(() => services.sessionController[method].call(receiver, { sessionId: REMOTE }), { code: 'session/not-found' })
    }
    for (const address of [{ kind: 'subagent', parentSessionId: REMOTE, childSessionId: LOCAL }, { kind: 'subagent', parentSessionId: LOCAL, childSessionId: REMOTE }]) {
      assert.throws(() => services.sessionController.page.call(receiver, { address }), { code: 'session/not-found' })
    }
    assert.throws(() => services.sessionController.resolveAgent.call(receiver, REMOTE), { code: 'session/not-found' })
  }
  const address = { kind: 'session', sessionId: REMOTE }
  services.sessionController.follow.call(owner, { address })
  services.sessionController.follow.call(owner, { address, activate: true })
  services.sessionController.follow.call(owner, { address: { kind: 'session', sessionId: LOCAL }, activate: true })
  assert.deepEqual(opened, [REMOTE, LOCAL])
})

test('a disposing guard still filters until native teardown completes', async () => {
  const services = makeServices()
  const drain = Promise.withResolvers()
  const dispose = guardWith(services, { onReady: ready => ready ? undefined : drain.promise })
  const pending = dispose()
  assert.equal(dispose(), pending)
  assert.deepEqual((await services.sessionController.list.call(inProcess, {})).items, [{ sessionId: LOCAL }])
  drain.resolve()
  await pending
  assert.equal(Object.hasOwn(services.sessionController, 'list'), false)
})

test('an incomplete or locked native API rolls back all wrappers and reports the isolation failure', () => {
  for (const failure of ['missing', 'frozen']) {
    const services = makeServices()
    const original = services.sessionController.list
    const ready = []
    if (failure === 'missing') services.sessionController.follow = undefined
    else Object.freeze(services.workspaceRegistry)
    const dispose = guardWith(services, { onReady: state => ready.push(state) })
    assert.equal(services.sessionController.list, original)
    assert.equal(Object.hasOwn(services.sessionController, 'list'), false)
    dispose()
    assert.deepEqual(ready, [false])
  }
})

test('getter-only descriptors and newer plugins survive hot reload, out-of-order teardown and repeat disposal', async () => {
  const services = makeServices()
  const { workspaceRegistry, sessionController } = services
  const ready = []
  const original = sessionController.list
  const read = workspaceRegistry.list
  Object.defineProperty(workspaceRegistry, 'list', { get: () => read, configurable: true, enumerable: false })
  const before = Object.getOwnPropertyDescriptor(workspaceRegistry, 'list')
  const first = guardWith(services, { onReady: active => ready.push(active) })
  const second = guardWith(services)
  const other = () => 'newer plugin'
  sessionController.prompt = other
  first()
  first()
  assert.deepEqual(ready, [true, false])
  assert.deepEqual((await sessionController.list({})).items.map(item => item.sessionId), [LOCAL])
  assert.deepEqual(workspaceRegistry.list().map(record => record.id), ['w-local'])
  second()
  assert.equal(sessionController.list, original)
  assert.equal(sessionController.prompt, other)
  assert.deepEqual(Object.getOwnPropertyDescriptor(workspaceRegistry, 'list'), before)
})
