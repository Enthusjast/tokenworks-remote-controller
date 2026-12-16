import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import pkg from '../../package.json' with { type: 'json' }
import { viewSchema } from '../../lib/contract.js'
import { Controller } from '../../lib/controller.js'
import { nativeRuntime } from '../native-runtime.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DeviceChannel } from '../../lib/device-channel.js'
import { DeviceStore } from '../../lib/device-store.js'
import { makeIssuer } from '../../lib/probe.js'
import { ControllerError } from '../../lib/issuer.js'

const bridge = process.env.TOKENWORKS_BRIDGE
const legacy = process.env.TOKENWORKS_LEGACY_BRIDGE
if (!bridge || !legacy || !process.env.TOKENWORKS_MOBILE) throw new Error('Set TOKENWORKS_BRIDGE, TOKENWORKS_LEGACY_BRIDGE and TOKENWORKS_MOBILE (see README)')
const harnessPath = directory => realpath(join(directory, 'test/helpers/harness.mjs'))
const [desktopHarness, legacyHarness] = await Promise.all([harnessPath(bridge), harnessPath(legacy)])
assert.notEqual(desktopHarness, legacyHarness, 'The desktop and legacy bridges must be separate installations')
const harness = await import(pathToFileURL(desktopHarness).href)
const { startHarness: startLegacy } = await import(pathToFileURL(legacyHarness).href)
const { waitFor } = harness
const view = controller => viewSchema.parse(controller.view(-1))
const phase = (controller, name) => waitFor(() => {
  const v = view(controller)
  if (v.phase === name) return v
  if (['failed', 'revoked'].includes(v.phase)) throw new Error(`Expected ${name}; got ${JSON.stringify(v.problem)}`)
}, 4_500)

async function fixture(t, start = harness.startHarness) {
  const h = await start({ stepMs: 45 })
  t.after(() => h.close())
  const root = await mkdtemp(join(tmpdir(), 'tw-controller-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // Exercise the real file persistence path, substituting only the OS vault transport.
  const key = randomBytes(32)
  const storage = {
    async secureStorageStatus() { return { available: true, backend: 'integration-test' } },
    async secureStorageEncrypt(base64) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(Buffer.from(base64, 'base64')), cipher.final(), cipher.getAuthTag()]).toString('base64')
    },
    async secureStorageDecrypt(base64) {
      const data = Buffer.from(base64, 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(-16))
      return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('base64')
    },
  }
  const tickets = []
  let pendingDiscovery
  function holdDiscovery() {
    const ready = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(release.resolve)
    pendingDiscovery = async result => {
      ready.resolve(result)
      await release.promise // 即使切换账号后旧请求被中止，也刻意让真实的旧响应晚到。
    }
    return { ready: ready.promise, release: release.resolve }
  }
  let authorization = makeIssuer({ development: true, bootstrapUrl: h.issuerBase + 'bootstrap' })
  const issuer = new Proxy({}, { get: (_, property) => {
    if (property === 'ticket') return async (binding, signal) => {
      const attempt = { binding }
      tickets.push(attempt)
      const grant = await authorization.ticket(binding, signal)
      attempt.value = grant.ticket
      return grant
    }
    const target = authorization[property]
    if (property === 'hosts') return async (...args) => {
      const hold = pendingDiscovery
      pendingDiscovery = undefined
      const result = await target.call(issuer, ...args)
      if (hold) await hold(result)
      return result
    }
    return typeof target === 'function' ? target.bind(authorization) : target
  } })
  const useAccount = base => { authorization = makeIssuer({ development: true, bootstrapUrl: base + 'bootstrap' }) }
  const create = (directory = 'controller', options = {}) => {
    const channels = []
    const store = new DeviceStore(join(root, directory), () => storage)
    const write = store.write.bind(store)
    let revoked = false
    store.write = async (...args) => {
      await write(...args)
      if (args[1] === 'revoked') revoked = true
    }
    const controller = new Controller({ issuer, version: pkg.version, deviceName: '控制电脑 A', retryDelay: () => 120, store,
      dial(url, signal, onEnd) { const channel = new DeviceChannel(url, signal, onEnd); channels.push(channel); return channel },
      ...options,
    })
    t.after(() => controller.dispose())
    return { controller, channels, persistedRevocation: () => revoked }
  }
  return { h, create, tickets, useAccount, holdDiscovery }
}

async function select(controller, id) {
  await controller.refresh(view(controller).scope)
  const before = view(controller)
  assert.ok(before.hosts.length, JSON.stringify(before.problem))
  controller.connect(before.scope, id ?? before.hosts[0].id)
  return before.hosts[0].id
}

async function trust(h, controller, expected = 'desktop') {
  const pairing = await phase(controller, 'pairing')
  const pending = await waitFor(() => h.remote.enrollmentRequest())
  assert.equal(pending.platform, expected)
  assert.match(pairing.pairingCode, /^\d{6}$/)
  assert.equal(pending.code, pairing.pairingCode)
  h.remote.decideEnrollment(pending.deviceId, true)
  return { pending, connected: await phase(controller, 'connected') }
}

test('desktop trust is local, restart keeps identity, revocation survives restart', async t => {
  const { h, create, tickets } = await fixture(t)
  const { controller } = create()
  const host = await select(controller)
  const pairing = await phase(controller, 'pairing')
  const denied = await waitFor(() => h.remote.enrollmentRequest())
  h.remote.decideEnrollment(denied.deviceId, false)
  await phase(controller, 'failed')
  assert.equal(view(controller).problem.code, 'declined')
  controller.connect(pairing.scope, host)
  const { pending } = await trust(h, controller)
  assert.equal(h.remote.devices.get(pending.deviceId).platform, 'desktop')
  const [discovery, binding] = [tickets.find(row => !row.binding), tickets.find(row => row.binding)]
  assert.notEqual(discovery.value, binding.value)
  assert.deepEqual(binding.binding, { hostId: host, deviceId: pending.deviceId })
  await controller.dispose()
  const { controller: next, persistedRevocation } = create()
  await select(next, host)
  const connected = await phase(next, 'connected')
  assert.equal(h.remote.enrollmentRequest(), undefined)
  await h.remote.removeDevice(pending.deviceId)
  await phase(next, 'revoked')
  assert.throws(() => next.connect(connected.scope, host), { code: 'revoked' })
  await waitFor(() => h.remote.devices.get(pending.deviceId) === undefined)
  await waitFor(persistedRevocation)
  await next.dispose()
  const before = tickets.length
  const { controller: restarted, channels } = create()
  await select(restarted, host)
  await phase(restarted, 'revoked')
  assert.ok(!tickets.slice(before).some(ticket => ticket.binding), 'revocation is enforced before requesting a bound ticket')
  assert.equal(channels.length, 0, 'a locally revoked device must not dial the target')
  assert.equal(h.remote.enrollmentRequest(), undefined)
})

test('old bridge refuses desktop and does not show a misleading local confirmation', async t => {
  const { h, create } = await fixture(t, startLegacy)
  const { controller } = create('legacy')
  await select(controller)
  const state = await phase(controller, 'failed')
  assert.equal(state.problem.code, 'desktop-enroll-rejected')
  assert.equal(h.remote.enrollmentRequest(), undefined)
})

test('explicit Android compatibility pairs with an un-upgraded target and stays visibly labeled', async t => {
  const { h, create } = await fixture(t, startLegacy)
  const { controller } = create('compat', { platform: 'android' })
  assert.equal(view(controller).reportedPlatform, 'android')
  await select(controller)
  const { pending, connected } = await trust(h, controller, 'android')
  assert.equal(pending.platform, 'android')
  assert.equal(connected.reportedPlatform, 'android')
})

test('unmodified v2 controller and bridge: a large existing chat syncs without breaking other subscriptions', async t => {
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  const { h, create } = await fixture(t, startLegacy)
  const long = h.dsh.session('large')
  for (let i = 0; i < 55; i++) {
    long.events.push({ type: 'assistant/message', seq: long.events.length, time: Date.now(),
      data: { message: { content: [{ type: 'text', text: `row-${i}:` + 'x'.repeat(24_000) }] } } })
  }
  h.dsh.session('short')
  const { controller } = create('v2', { platform: 'android', createMirror: runtime.createMirror })
  await select(controller)
  await trust(h, controller, 'android')
  const [mirror] = controller.mirrors()
  await mirror.ready()
  const status = view(controller).connections[0].mirror
  assert.equal(status.state, 'ready', JSON.stringify(status.failures))
  assert.equal(status.loaded, 2)
  const { items, hasMore } = await mirror.page('large')
  assert.equal(items.length, 50)
  assert.ok(hasMore)
  assert.ok(items[0].text.startsWith('row-5:'))
  assert.ok(items.at(-1).text.startsWith('row-54:'))
  const older = await mirror.page('large', items[0].seq)
  assert.equal(older.items.length, 5)
  assert.equal(older.hasMore, false)
  assert.ok(older.items[0].text.startsWith('row-0:'))
  const [peer] = h.companion.sessions
  const subscriptions = peer.subscriptions('sessions.open')
  assert.deepEqual(subscriptions.map(sub => sub.sessionId).sort(), ['large', 'short'])
  assert.ok(subscriptions.every(sub => sub.started))
  assert.equal(h.companion.hub.existingView('large').subscriberCount, 1)
  // Keep the transport open so disconnect cannot mask a missed unsubscribe.
  await mirror.stop()
  await waitFor(() => peer.subscriptions('sessions.open').length === 0)
  assert.equal(peer.closed, false)
  assert.equal(h.companion.hub.existingView('large')?.subscriberCount ?? 0, 0)
})

test('a delta exceeding the bridge limit releases the failed subscription and resumes via a paged snapshot', async t => {
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  const { h, create } = await fixture(t, startLegacy)
  const session = h.dsh.session('delta')
  const append = text => session.events.push({ type: 'assistant/message', seq: session.events.length, time: Date.now(),
    data: { message: { content: [{ type: 'text', text }] } } })
  append('initial')
  const { controller, channels } = create('delta', { platform: 'android', createMirror: runtime.createMirror })
  await select(controller)
  await trust(h, controller, 'android')
  const [mirror] = controller.mirrors()
  await mirror.ready()
  assert.equal((await mirror.page('delta')).items[0].text, 'initial')
  channels[0].close(new ControllerError('disconnected', 'connection'))
  for (let i = 0; i < 50; i++) append(`row-${i}:` + 'x'.repeat(24_000))
  await waitFor(() => channels.length >= 3 && mirror.status().state === 'ready', 4500)
  const { items } = await mirror.page('delta')
  assert.equal(items.length, 50)
  assert.ok(items.at(-1).text.startsWith('row-49:'))
  assert.equal(channels.length, 3)
  assert.equal(h.companion.sessions.size, 1)
  const [peer] = h.companion.sessions
  assert.deepEqual(peer.subscriptions('sessions.open').map(s => [s.sessionId, s.started]), [['delta', true]])
})

test('default desktop identity pairs with a desktop-capable target', async t => {
  const { h, create } = await fixture(t)
  const { controller } = create('desktop-report')
  assert.equal(view(controller).reportedPlatform, 'desktop')
  await select(controller)
  const { pending } = await trust(h, controller, 'desktop')
  assert.equal(pending.platform, 'desktop')
})

for (const lost of [false, true]) test(`native new-session routing survives a pre-attachment upsert (${lost ? 'lost reply and ledger replay' : 'normal reply'})`, async t => {
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  const { h, create } = await fixture(t, startLegacy)
  h.dsh.session('existing')
  const { controller, channels } = create('workspace-race', { platform: 'android', createMirror: runtime.createMirror })
  await select(controller)
  await trust(h, controller, 'android')
  const [mirror] = controller.mirrors()
  await mirror.ready()
  const [original] = runtime.registry.list()
  const [existingId] = original.sessionIds
  // Reproduce DSH's createSession -> session/created -> attachSession ordering. Let the real
  // bridge compute and send its cwd hash before the command is allowed to complete.
  const added = Promise.withResolvers()
  const accept = mirror.accept.bind(mirror)
  mirror.accept = (frame, channel) => {
    accept(frame, channel)
    if (frame.event === 'session.upsert' && frame.data.id === 'blank') added.resolve(frame.data.workspaceId)
  }
  let creations = 0
  h.dsh.create = async ({ workspaceId }) => {
    creations++
    assert.equal(workspaceId, h.dsh.workspace.id)
    h.dsh.session('blank')
    h.dsh.workspace.sessionIds = h.dsh.workspace.sessionIds.filter(id => id !== 'blank')
    h.dsh.emit('session', 'added', 'blank')
    assert.match(await added.promise, /^cwd_[A-Za-z0-9_-]{16}$/)
    await mirror.ready()
    h.dsh.workspace.sessionIds.push('blank')
    return 'blank'
  }
  const requests = []
  const channel = channels[0]
  const send = channel.request.bind(channel)
  channel.request = async (method, params, onResult) => {
    const response = await send(method, params, onResult)
    if (method === 'sessions.create') {
      requests.push(params.requestId)
      // Drop only the response. The unmodified target bridge has already committed the id.
      if (lost && requests.length === 1) throw Object.assign(new Error('request-timeout'), { uncertain: true })
    }
    return response
  }
  if (lost) {
    await assert.rejects(runtime.workspaces.start({ workspaceId: original.id }), { code: 'session/remote-create-failed' })
    await mirror.ready()
    assert.deepEqual(runtime.registry.list().map(ws => ws.id), [original.id])
    assert.deepEqual(original.sessionIds, [existingId])
  }
  const created = await runtime.workspaces.start({ workspaceId: original.id })
  await mirror.ready()
  assert.equal(creations, 1)
  assert.equal(requests.length, lost ? 2 : 1)
  assert.equal(new Set(requests).size, 1)
  assert.equal(created.remote, true)
  assert.deepEqual(runtime.registry.list().map(ws => ws.id), [original.id])
  assert.deepEqual(original.sessionIds, [existingId, created.sessionId])
  assert.equal(runtime.sessions.get(created.sessionId).header.cwd, original.path)
  assert.equal(mirror.status().sessions.find(s => s.id === 'blank').workspaceId, 'w1')
})

test('real relay, desktop-capability bridge, native DSH: create, claim, render and disconnect without cancelling', async t => {
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  const { h, create } = await fixture(t)
  const { controller } = create('native', { createMirror: runtime.createMirror })
  await select(controller)
  await trust(h, controller)
  const [mirror] = controller.mirrors()
  await mirror.ready()
  const { sessionId } = await mirror.createBlankSession('w1')
  const agent = runtime.agents.get(sessionId)
  const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'STEPS:1' }] })
  agent.followup(input)
  const log = () => agent.session.snapshotEvents()
  await waitFor(() => log().some(e => e.type === 'assistant/message'))
  await waitFor(() => agent.status === 'idle')
  assert.equal(agent.inbox.hasPending, false)
  assert.deepEqual(log().filter(e => e.type === 'user/message').map(e => e.data.id), [input.id])
  assert.deepEqual(log().filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text), ['完成了。'])
  assert.equal(h.dsh.prompts.length, 1)
  const remoteId = h.dsh.prompts[0].sessionId
  const history = await mirror.page(remoteId)
  assert.ok(history.items.some(item => item.text === '完成了。'))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'STEPS:3' }] }))
  await waitFor(() => h.dsh.prompts.length === 2)
  await controller.disconnect(controller.scope)
  assert.equal(runtime.agents.get(sessionId), undefined)
  await waitFor(() => !h.dsh.session(remoteId).running)
  assert.deepEqual(h.dsh.cancelCalls, [])
})

test('every connection builds a mirror host, feeds it channel events and tears it down', async t => {
  const { h, create } = await fixture(t)
  const mirrors = []
  const { controller } = create('mirror', { createMirror: () => {
    const mirror = { started: undefined, frames: [], stopped: false,
      // 真实镜像宿主会订阅会话列表；桩也订阅一次，通道事件才会流过来。
      async start(context) { this.started = context; await context.channel.request('sessions.watch') },
      accept(frame) { this.frames.push(frame) },
      async stop() { this.stopped = true } }
    mirrors.push(mirror)
    return mirror
  } })
  await select(controller)
  await trust(h, controller)
  await waitFor(() => mirrors.length === 1 && mirrors[0].started)
  const mirror = mirrors[0]
  assert.equal(mirror.started.host.id, view(controller).hostId)
  assert.ok(mirror.started.hello.capabilities.includes('sessions.follow'))
  assert.ok(mirror.started.hello.capabilities.includes('sessions.prompt'))
  // 目标电脑新增会话时，通道事件会转给镜像宿主。
  await h.dsh.create()
  await waitFor(() => mirror.frames.some(frame => frame.event === 'session.upsert'))
  controller.disconnect(view(controller).scope, mirror.started.host.id)
  await waitFor(() => mirror.stopped)
  assert.deepEqual(view(controller).connections, [])
  assert.equal(view(controller).hostId, undefined)
})

test('old-account discovery resolving after a switch cannot reopen a stale view', { timeout: 15_000 }, async t => {
  const { h, create, useAccount, holdDiscovery } = await fixture(t)
  const { controller } = create()
  const host = await select(controller)
  await trust(h, controller)
  const scope = view(controller).scope
  const gate = holdDiscovery()
  const old = controller.refresh(scope)
  const response = await Promise.race([gate.ready, old.then(() => assert.fail('old discovery did not reach the barrier'))])
  assert.ok(response.hosts.some(entry => entry.hostId === host))
  const stale = assert.rejects(old, { code: 'stale-view' })
  controller.accountChanged()
  useAccount(await h.switchAccount('ustc:controller-other'))
  const current = view(controller).scope
  assert.notEqual(current, scope)
  await controller.refresh(current)
  assert.deepEqual(view(controller).hosts, [])
  gate.release()
  await stale
  const after = view(controller)
  assert.equal(after.scope, current)
  assert.deepEqual(after.hosts, [])
  assert.deepEqual(after.connections, [])
  assert.equal(after.problem, undefined)
  assert.throws(() => controller.connect(scope, host), { code: 'stale-view' })
})

test('an offline target remains visible but cannot accept connections', async t => {
  const { h, create } = await fixture(t)
  const { controller } = create()
  const host = await select(controller)
  await trust(h, controller)
  controller.disconnect(view(controller).scope)
  await h.remote.shutdown()
  await controller.refresh(view(controller).scope)
  assert.equal(view(controller).hosts[0].online, false)
  controller.connect(view(controller).scope, host)
  await phase(controller, 'offline')
})
