import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { Controller } from '../lib/controller.js'
import { ControllerError } from '../lib/issuer.js'
import { DevicePreferences } from '../lib/preferences.js'
import { parseConfig } from '../lib/config.js'
import { viewSchema } from '../lib/contract.js'
import { nativeRuntime } from './native-runtime.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

async function until(predicate) {
  const deadline = Date.now() + 2500
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('runtime did not reach expected state')
    await turn()
  }
}
const targets = ['A', 'B', 'C'].map(name => ({ id: name.repeat(43), name, online: true, registered: new Set(), lastSeenAt: null }))
const [a, b, c] = targets.map(host => host.id)
const config = { issuer: 'test', relayUrl: 'https://relay.example/' }
const capabilities = ['sessions.list', 'sessions.follow', 'sessions.prompt', 'sessions.cancel', 'workspaces.list', 'questions', 'approvals']
const summary = { id: 'same', title: 'Project', state: 'idle', updatedAt: 1, workspaceId: 'space', model: { id: 'test', label: 'Test' } }
const failure = code => new ControllerError(code, 'connection')

async function fixture(t, options = {}) {
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  const state = { discoveries: 0, tickets: 0, links: [], account: 'alice', online: true }
  const controller = new Controller({
    issuer: { async ticket() { state.tickets++; return { account: state.account, ticket: 'test' } } }, retryDelay: () => 0,
    store: { async read() { return { status: 'trusted', identity: { deviceId: 'trusted' } } }, async write(key, status) { state.persisted = status } },
    discoverHosts: async () => {
      state.discoveries++
      return { config, account: state.account, hosts: targets.map(target => ({ ...target, online: state.online })) }
    },
    createMirror: runtime.createMirror,
    dial(_url, signal, end) {
      const calls = []
      const channel = {
        calls, async handshake({ host }) { this.id = host.id },
        async hello() { return { capabilities, maxPromptChars: 1000 } },
        start(accept) { this.accept = accept }, close: end,
        async request(method, params, onResult) {
          calls.push({ method, params })
          const result = ({
            'workspaces.list': { items: [{ id: 'space', title: 'lab' }] }, 'sessions.list': { items: [summary] },
            'sessions.watch': { sub: 1 }, 'sessions.open': { sub: 2, summary, mode: params?.sinceSeq ? 'delta' : 'snapshot', items: [], hasMore: false },
            'approvals.watch': { sub: 3, items: [] }, 'questions.watch': { sub: 4, items: [] },
            'sessions.prompt': { accepted: true }, 'sessions.cancel': { accepted: true }, unsubscribe: {},
          })[method]
          assert.ok(result, `unexpected method ${method}`)
          onResult?.(result)
          return result
        },
      }
      signal.addEventListener('abort', () => end(failure('cancelled')), { once: true })
      state.links.push(channel)
      return channel
    }, ...options,
  })
  t.after(() => controller.dispose())
  const view = () => viewSchema.parse(controller.view(-1))
  const link = id => view().connections.find(link => link.hostId === id)
  await controller.refresh(controller.scope)
  return { controller, state, runtime, view, link, ready: id => until(() => link(id)?.mirror.state === 'ready') }
}

test('same session ids on simultaneous computers are isolated; native DSH commits one input and one revised reply', async t => {
  const { controller, state, view, link, ready, runtime } = await fixture(t, { maxConnections: 2 })
  const { scope } = controller
  controller.connect(scope, a)
  controller.connect(scope, b)
  assert.throws(() => controller.connect(scope, c), { code: 'connection-limit' })
  await Promise.all([ready(a), ready(b)])
  assert.equal(state.discoveries, 1)
  assert.equal(state.tickets, 2)
  const first = link(a), second = link(b)
  assert.notEqual(first.workspaces[0], second.workspaces[0])
  const id = first.mirror.sessions[0].localId
  const other = second.mirror.sessions[0].localId
  assert.notEqual(id, other)
  const agent = runtime.agents.get(id)
  const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '任务' }] })
  agent.followup(message)
  const channel = state.links.find(channel => channel.id === a)
  await until(() => channel.calls.some(call => call.method === 'sessions.prompt'))
  const sent = channel.calls.find(call => call.method === 'sessions.prompt').params
  const emit = (event, data) => channel.accept({ event, sub: 2, data })
  const receipt = { kind: 'user-message', id: 'u', from: 'this-device', seq: 1, rev: 1, turnId: 't', parts: sent.parts, requestId: sent.requestId }
  emit('item.add', receipt)
  emit('session.summary', { ...summary, state: 'running' })
  emit('item.update', { ...receipt, rev: 2 })
  const answer = { kind: 'assistant-message', id: 'a', seq: 2, rev: 1, turnId: 't', streaming: true, text: '12' }
  emit('item.add', answer)
  emit('item.delta', { id: 'a', n: 0, append: '3' })
  emit('item.update', { ...answer, rev: 2, streaming: false, text: '10' })
  emit('session.summary', summary)
  await agent.whenIdle()
  assert.equal(agent.inbox.hasPending, false)
  const events = runtime.sessions.get(id).snapshotEvents()
  assert.deepEqual(events.filter(e => e.type === 'user/message').map(e => e.data.id), [message.id])
  assert.deepEqual(events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text), ['10'])
  assert.equal(runtime.agents.turnBoundaryOf(agent.session).openTurnStartSeq, null)
  assert.equal(runtime.agents.turnBoundaryOf(agent.session).lastTurn, 1)
  assert.equal(runtime.agents.turnBoundaryOf(runtime.sessions.get(other)).lastTurn, 0)
  assert.equal(controller.view(view().revision), null)
  await controller.disconnect(scope, a)
  assert.equal(runtime.agents.get(id), undefined)
  assert.equal(runtime.sessions.get(id), undefined)
  assert.ok(runtime.agents.get(other))
  assert.throws(() => controller.requireMirror(first.scope), { code: 'stale-view' })
  assert.equal(view().connections.length, 1)
  await controller.accountChanged()
  assert.equal(runtime.agents.get(other), undefined)
  assert.equal(view().hosts.length, 0)
  assert.ok(state.links.every(channel => !channel.calls.some(call => call.method === 'sessions.cancel')))
})

test('transport loss pauses the existing Agent; resume sends its cursor and rejects stale actions', async t => {
  const { controller, state, runtime, ready, link } = await fixture(t)
  controller.connect(controller.scope, a)
  await ready(a)
  const old = link(a)
  const id = old.mirror.sessions[0].localId
  const agent = runtime.agents.get(id)
  state.links[0].accept({ sub: 2, event: 'item.add', data: { kind: 'assistant-message', id: 'unfinished', seq: 5, rev: 1, turnId: 't', streaming: true, text: 'answer' } })
  state.links[0].close(failure('disconnected'))
  await until(() => state.links.length > 1)
  await ready(a)
  assert.equal(runtime.agents.get(id), agent)
  assert.throws(() => controller.requireMirror(old.scope), { code: 'stale-view' })
  const reopen = state.links[1].calls.find(call => call.method === 'sessions.open')
  assert.equal(reopen.params.sinceSeq, 5)
  assert.deepEqual(reopen.params.refresh, ['unfinished'])
  state.links[0].accept({ sub: 1, event: 'session.remove', data: { id: 'same' } })
  assert.equal(link(a).mirror.loaded, 1)
})

test('offline recovery wakes on discovery; revocation survives a manual retry without enrollment', async t => {
  const { controller, state, ready, link } = await fixture(t)
  state.online = false
  await controller.refresh(controller.scope)
  controller.connect(controller.scope, a)
  await until(() => link(a)?.phase === 'offline')
  assert.equal(state.links.length, 0)
  state.online = true
  await controller.refresh(controller.scope)
  await ready(a)
  state.links[0].close(failure('revoked'))
  await until(() => state.persisted === 'revoked')
  assert.throws(() => controller.connect(controller.scope, a), { code: 'revoked' })
  assert.equal(state.tickets, 1)
})

test('failed isolation reports degraded service, and resync can restore an existing transport', async t => {
  let provision
  const { controller, state, link, runtime, ready } = await fixture(t, { createMirror: change => {
    if (!provision) throw failure('isolation-unavailable')
    return provision(change)
  } })
  controller.connect(controller.scope, a)
  await until(() => link(a)?.mirror.state === 'failed')
  assert.equal(link(a).mirror.problem, 'isolation-unavailable')
  provision = runtime.createMirror
  await controller.resync(link(a).scope)
  await ready(a)
  assert.equal(state.tickets, 1)
})

test('listing diagnostics survive startup cleanup and clear after resync', async t => {
  let failing = true
  const { controller, link, ready, state } = await fixture(t, { createMirror: change => {
    const mirror = runtime.createMirror(change)
    const start = mirror.start.bind(mirror)
    mirror.start = context => {
      const request = context.channel.request.bind(context.channel)
      context.channel.request = async (method, ...args) => {
        if (failing && method === 'sessions.list') throw Object.assign(new Error('private user path'), { code: 'forbidden' })
        return request(method, ...args)
      }
      return start(context)
    }
    return mirror
  } })
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  controller.connect(controller.scope, a)
  await until(() => link(a)?.mirror.state === 'failed')
  assert.deepEqual(link(a).mirror.failures, [{ stage: 'sessions.list', code: 'forbidden' }])
  failing = false
  await controller.resync(link(a).scope)
  await ready(a)
  assert.equal(link(a).mirror.failures, undefined)
  assert.equal(state.links.length, 1)
})

test('loss of isolation revokes old actions synchronously and resync waits for exact cleanup', async t => {
  const { controller, state, link, ready, runtime } = await fixture(t)
  controller.connect(controller.scope, a)
  await ready(a)
  const { scope, mirror } = link(a)
  const first = runtime.agents.get(mirror.sessions[0].localId)
  const cleanup = controller.isolationLost()
  assert.throws(() => controller.requireMirror(scope), { code: 'stale-view' })
  assert.equal(link(a).mirror.problem, 'isolation-unavailable')
  await cleanup
  assert.equal(runtime.agents.get(first.id), undefined)
  await controller.resync(link(a).scope)
  await ready(a)
  assert.notEqual(runtime.agents.get(first.id), first)
  assert.equal(state.tickets, 1)
})

test('automatic connections are opt-in, scoped to identity and disabled by manual disconnect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'twrc-pref-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const make = () => fixture(t, { preferences: new DevicePreferences(dir) })
  const first = await make()
  assert.equal(first.state.links.length, 0)
  first.controller.connect(first.controller.scope, a)
  await first.ready(a)
  await first.controller.automatic(first.controller.scope, a, true)
  await first.controller.dispose()
  const second = await make()
  await second.ready(a)
  assert.equal(second.state.tickets, 1)
  await second.controller.disconnect(second.controller.scope, a)
  const third = await make()
  assert.equal(third.view().connections.length, 0)
  assert.ok(third.view().hosts[0].lastConnected)
  const other = await fixture(t, { preferences: new DevicePreferences(dir), discoverHosts: async () => ({ config, account: 'bob', hosts: targets }) })
  assert.equal(other.view().hosts[0].lastConnected, undefined)
})

test('invalid deployment config fails before registration or a network request', () => {
  for (const input of [{ loginClient: 'hos' }, { deviceName: ' ' }, { deviceName: 'x'.repeat(65) }, { syncConcurrency: 0 }, { maxConnections: 99 },
    { callbackPort: 65536 }, { development: true, bootstrapUrl: 'http://example.org/bootstrap' }, { loginClient: 'host', clientId: 'alone' },
    { scopes: [''] }, { issuer: 'http://localhost:11/' }, { mirrorSessions: 'off' }]) assert.ok(parseConfig(input).invalid)
  assert.equal(parseConfig({ development: true, bootstrapUrl: 'http://127.0.0.1:3210/bootstrap', dataDirectory: '/var/data' }).config.dataDirectory, '/var/data/development')
})
