import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { nativeRuntime } from './native-runtime.js'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SERVICE, viewSchema } from '../lib/contract.js'
import Plugin from '../lib/index.js'
import { MOBILE_REGISTRATION } from '../lib/probe.js'

const desktopServices = { async secureStorageStatus() { return { available: true } } }
const desktop = ctx => ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).get(SERVICE)
const entry = { oidc: { issuer: 'https://id.example/oidc', clientId: 'desktop-client', scopes: ['openid'] } }

async function host(t, oidcAccounts, config = {}) {
  const ctx = new Context()
  ctx.provide('desktopServices', desktopServices)
  if (oidcAccounts) ctx.provide('oidcAccounts', oidcAccounts)
  const dataDirectory = await mkdtemp(join(tmpdir(), 'tw-host-'))
  t.after(() => rm(dataDirectory, { recursive: true, force: true }))
  const fiber = ctx.plugin(Plugin, { dataDirectory, ...config })
  t.after(() => fiber.dispose())
  await fiber.inertia
  return desktop(ctx)
}

test('desktop listeners can register scoped tools and instructions on two mirror agents without a local task', async t => {
  const runtime = await nativeRuntime()
  t.after(() => runtime.dispose())
  const { ctx, agents, sessions } = runtime
  const directory = await mkdtemp(join(tmpdir(), 'twrc-listeners-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const attached = new Set()
  // Separate provider: root-owned services would be visible without injection, masking the desktop failure.
  await ctx.plugin(function desktopServices(ctx) {
    ctx.provide('tools', { include(agent) { attached.add(agent.id) } })
    ctx.provide('systemPrompt', { section(agent) { assert.ok(attached.has(agent.id)) } })
    ctx.on('agent/created', ({ agent }) => {
      const nested = createScope(agent.ctx, agent)
      nested.ctx.tools.include(agent)
      nested.ctx.systemPrompt.section(agent)
      nested.ctx.effect(() => () => { attached.delete(agent.id) })
    })
  }).inertia
  // Supply the native controller surface required by the inbound isolation layer.
  const controller = {}
  for (const method of ['list', 'search', 'projections', 'observeProjections', 'page', 'events', 'follow', 'observeEvent', 'state',
    'observeState', 'wait', 'prompt', 'cancel', 'updateQueue', 'selectModel', 'attachment', 'rename', 'fork', 'resolveAgent', 'control', 'create']) {
    controller[method] = () => assert.fail(`unexpected local call: ${method}`)
  }
  ctx.provide('sessionController', controller)
  ctx.provide('workspaceController', { follow: controller.follow })
  const plugin = ctx.plugin(Plugin, { dataDirectory: directory })
  await plugin.inertia
  const mirror = ctx.get(SERVICE).controller.createMirror(() => {})
  t.after(() => mirror.stop())
  const items = ['one', 'two'].map(id => ({ id, workspaceId: 'work', state: 'idle', updatedAt: 1 }))
  let sub = 0
  await mirror.start({ host: { id: 'host', name: 'Computer' }, hello: { capabilities: ['sessions.list', 'sessions.follow', 'sessions.prompt'] },
    channel: { async request(method, params, accept) {
      const result = method === 'sessions.open' ? { sub: ++sub, mode: 'snapshot', summary: items.find(s => s.id === params.sessionId), items: [] }
        : method === 'sessions.list' ? { items } : { sub: ++sub }
      accept?.(result)
      return result
    } } })
  await mirror.ready()
  const status = mirror.status()
  assert.equal(status.loaded, 2, JSON.stringify(status.failures))
  for (const { localId } of status.sessions) {
    assert.ok(attached.has(localId))
    assert.equal(agents.get(localId).session, sessions.get(localId))
  }
  await mirror.stop()
  assert.equal(attached.size, 0)
  await plugin.dispose()
})

test('Host starts signed out with the mobile client registration and stops at the plugin login', async t => {
  const calls = []
  const remote = await host(t, {
    profiles: new Map([['campus', entry]]),
    async configuration() { return { profiles: [{ id: 'campus' }] } },
    async authorizedFetch(profile, url) { calls.push({ profile, url }); return Response.json({}) },
  })
  const state = viewSchema.parse(remote.view(-1))
  assert.deepEqual(state.account, { signedIn: false, name: '' })
  assert.equal(state.reportedPlatform, 'desktop')
  assert.ok(state.deviceName.length > 0)
  await remote.refresh(state.scope)
  assert.deepEqual(viewSchema.parse(remote.view(-1)).problem, { code: 'login-required', stage: 'bootstrap', retryable: false })
  assert.deepEqual(calls, [], 'the host sign-in token is never used for school requests')
  await assert.rejects(remote.complete('not-the-current-scope', `${MOBILE_REGISTRATION.redirectUri}?code=x`), { code: 'tokenworks-remote-controller/stale-view' })
})

test('Host starts without any host sign-in service', async t => {
  const remote = await host(t)
  const state = viewSchema.parse(remote.view(-1))
  await remote.refresh(state.scope)
  assert.deepEqual(viewSchema.parse(remote.view(-1)).problem, { code: 'login-required', stage: 'bootstrap', retryable: false })
})

test('the host login mode still refuses an unpaired profile without sending a token', async t => {
  const calls = []
  const remote = await host(t, {
    profiles: new Map([['campus', entry]]),
    async configuration() { return { profiles: [{ id: 'campus' }] } },
    async authorizedFetch(profile, url) { calls.push({ profile, url }); return Response.json({}) },
  }, { loginClient: 'host' })
  const state = viewSchema.parse(remote.view(-1))
  await remote.refresh(state.scope)
  assert.deepEqual(calls, [])
  assert.deepEqual(viewSchema.parse(remote.view(-1)).problem, { code: 'school-config-required', stage: 'bootstrap', retryable: false })
})

test('polling exposes status, not message content; interactive operations have separate endpoints', async t => {
  const remote = await host(t)
  const state = viewSchema.parse(remote.view(-1))
  // 会话历史和附件只能按需获取，不属于轮询快照。
  assert.deepEqual(state.connections, [])
  assert.equal(state.account.signedIn, false)
  assert.equal(remote.view(state.revision), null)
  assert.deepEqual(state.approvals, [])
  assert.deepEqual(state.questions, [])
  for (const method of ['open', 'earlier', 'moreSessions', 'create', 'prompt', 'cancel']) {
    assert.equal(typeof remote[method], 'undefined', `${method} belongs to the removed session panel`)
  }
  for (const method of ['decide', 'answer']) {
    assert.equal(typeof remote[method], 'function', `${method} answers pending requests from the settings page`)
  }
})

test('non-owner Typert peers cannot read the active remote desktop view', () => {
  const ctx = { invocation: { peer: { principal: { kind: 'delegated' } } } }
  assert.throws(() => Plugin.prototype.view.call({ ctx }, -1), { code: 'tokenworks-remote-controller/forbidden' })
})

test('a different registration never overwrites stored credentials until explicit local reset', async t => {
  const key = randomBytes(32)
  const vault = {
    async secureStorageStatus() { return { available: true } },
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
  const directory = await mkdtemp(join(tmpdir(), 'tw-host-upgrade-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // 0.4.1 写下的会话：没有登记信息，刷新令牌属于桌面客户端。
  const legacy = { refreshToken: 'refresh-1', dpop: { jkt: 'x'.repeat(43), sealed: Buffer.from('sealed').toString('base64') }, account: { sub: 'ustc:student', name: '张三' } }
  await writeFile(join(directory, 'school-session.json'), await vault.secureStorageEncrypt(Buffer.from(JSON.stringify(legacy)).toString('base64')))

  const ctx = new Context()
  ctx.provide('desktopServices', vault)
  const fiber = ctx.plugin(Plugin, { dataDirectory: directory })
  t.after(() => fiber.dispose())
  await fiber.inertia
  assert.throws(() => ctx.get(SERVICE).view(-1), { code: 'tokenworks-remote-controller/forbidden' })
  const remote = desktop(ctx)
  const state = viewSchema.parse(remote.view(-1))
  await remote.refresh(state.scope)
  assert.deepEqual(viewSchema.parse(remote.view(-1)).account, { signedIn: false, name: '' })
  assert.equal(viewSchema.parse(remote.view(-1)).problem.code, 'login-record-mismatch')
  assert.deepEqual(await readdir(directory), ['school-session.json'])
  await remote.resetLogin(remote.view(-1).scope)
  assert.deepEqual(await readdir(directory), [])
  assert.equal(MOBILE_REGISTRATION.clientId, 'tokenworks-mobile')
})
