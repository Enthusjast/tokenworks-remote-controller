import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { publishMirror } from '../lib/mirror.js'

/** 真实的 cordis 上下文（镜像 Agent 需要它建作用域），会话与 Agent 服务用记录调用的替身。 */
function context({ sessionData } = {}) {
  const calls = []
  const appends = []
  const session = {
    id: 'remote-1',
    header: { cwd: '/mirror/x' },
    append: (type, data, options) => { appends.push({ type, data, options }); return { seq: appends.length - 1 } },
  }
  const services = {
    sessions: {
      prepare: (...args) => { calls.push(['prepare', args]); return session },
      enter: value => { calls.push(['enter', value]); return () => calls.push(['detach']) },
      announce: value => { calls.push(['announce', value]) },
    },
    agents: {
      register: async agent => { calls.push(['register', agent]); return () => calls.push(['unregister']) },
    },
    ...(sessionData ? { sessionData } : {}),
  }
  const ctx = new Context()
  const get = ctx.get.bind(ctx)
  ctx.get = name => (Object.hasOwn(services, name) ? services[name] : get(name))
  return { ctx, calls, session, appends, names: () => calls.map(([name]) => name) }
}

const source = () => ({ prompt: async () => {}, cancel: () => {} })
const message = id => ({ id, role: 'user', content: [{ type: 'text', text: id }], source: { kind: 'user' } })

test('without a session data service the mirror session is prepared by id with its meta', async () => {
  const { ctx, calls, session, names } = context()
  const published = await publishMirror(ctx, { id: 'remote-1', cwd: '/mirror/x', createdAt: 5, createSource: source })
  assert.equal(published.session, session)
  assert.deepEqual(calls.find(([name]) => name === 'prepare')[1], ['remote-1', { meta: { cwd: '/mirror/x', createdAt: 5 } }])
  assert.equal(published.agent.id, 'remote-1')
  assert.equal(published.agent.remoteMirror, true)
  await published.dispose()
  assert.deepEqual(names(), ['prepare', 'enter', 'announce', 'register', 'unregister', 'detach'])
})

test('a refused announcement, wiring or registration leaves nothing entered', async () => {
  const announced = context()
  announced.ctx.get('sessions').announce = () => { throw new Error('session/created refused') }
  await assert.rejects(publishMirror(announced.ctx, { id: 'remote-1', cwd: '/mirror/x', createSource: source }), /refused/)
  assert.deepEqual(announced.names(), ['prepare', 'enter', 'detach'])

  const wired = context()
  await assert.rejects(publishMirror(wired.ctx, { id: 'remote-1', cwd: '/mirror/x', createSource: () => { throw new Error('wiring failed') } }), /wiring failed/)
  assert.deepEqual(wired.names(), ['prepare', 'enter', 'announce', 'detach'])

  const registered = context()
  registered.ctx.get('agents').register = async () => { throw new Error('agent already registered') }
  await assert.rejects(publishMirror(registered.ctx, { id: 'remote-1', cwd: '/mirror/x', createSource: source }), /already registered/)
  assert.deepEqual(registered.names(), ['prepare', 'enter', 'announce', 'detach'])
})

test('with a session data service the mirror session is prepared from in-memory session data', {
  skip: process.env.TOKENWORKS_DSH_VERSION === '0.2.2-rc.5',
}, async () => {
  const module = await import('@deepseek-ai/dsh-session-data')
  const { ctx, calls, names } = context({ sessionData: { bound: true } })
  const published = await publishMirror(ctx, { id: 'remote-1', cwd: '/mirror/x', createdAt: 5, createSource: source })
  const [data, options] = calls.find(([name]) => name === 'prepare')[1]
  assert.deepEqual(options, { mode: 'create' })
  assert.ok(data instanceof module.ArraySessionData, 'the session is built on array-backed data, so nothing is written to disk')
  assert.equal(data.header.id, 'remote-1')
  assert.equal(data.header.cwd, '/mirror/x')
  assert.equal(data.header.createdAt, 5)
  assert.equal(data.header.isSeeded, false)
  assert.equal(data.isEmpty, true)
  await published.dispose()
  assert.deepEqual(names(), ['prepare', 'enter', 'announce', 'register', 'unregister', 'detach'])
})

test('the mirror inbox records discards with an outcome and claims without one', async t => {
  const { ctx, appends } = context()
  const sent = Promise.withResolvers()
  const mirror = await publishMirror(ctx, { id: 'remote-1', cwd: '/mirror/x', createSource: () => ({ prompt: sent.resolve }) })
  t.after(() => mirror.dispose())
  const { agent } = mirror
  const seen = []
  ctx.on('agent/inbox/inserted', ({ message: item }) => seen.push(`inserted:${item.id}`))
  ctx.on('agent/inbox/discarded', ({ message: item }) => seen.push(`discarded:${item.id}`))
  ctx.on('agent/inbox/claimed', ({ message: item, turn }) => seen.push(`claimed:${item.id}:${turn}`))
  const splices = () => appends.filter(entry => entry.type === 'agent/inbox/spliced').map(entry => entry.data)

  agent.inbox.append('next-turn', message('m1'))
  agent.steer(message('m2'))
  assert.equal(agent.inbox.hasPending, true)
  assert.deepEqual(agent.inbox.nextTurn.map(item => item.id), ['m1'])
  assert.deepEqual(agent.inbox.nextStep.map(item => item.id), ['m2'])

  assert.equal(agent.inbox.remove('m1'), true, 'the official delete of a queued input is a discard')
  assert.equal(agent.inbox.replace('m2', message('m3')), true, 'the official edit discards the old input and queues the new one')
  const { requestId } = await sent.promise
  agent.applyItem({ kind: 'user-message', id: 'receipt', from: 'this-device', requestId, turnId: 't1' })
  agent.inbox.clear()
  assert.equal(agent.inbox.hasPending, false)

  assert.deepEqual(splices(), [
    { target: 'next-turn', start: 0, inserted: [message('m1')] },
    { target: 'next-step', start: 0, inserted: [message('m2')] },
    { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    { target: 'next-step', start: 0, removedCount: 1, inserted: [message('m3')], outcome: 'canceled' },
    { target: 'next-step', start: 0, removedCount: 1, inserted: [] },
  ])
  assert.deepEqual(seen, ['inserted:m1', 'inserted:m2', 'discarded:m1', 'discarded:m2', 'inserted:m3', 'claimed:m3:1'])
})

test('the mirror inbox normalises positions and refuses duplicate pending ids', async t => {
  const { ctx, appends } = context()
  const mirror = await publishMirror(ctx, { id: 'remote-1', cwd: '/mirror/x', createSource: source })
  t.after(() => mirror.dispose())
  const { agent } = mirror
  const splices = () => appends.filter(entry => entry.type === 'agent/inbox/spliced').map(entry => entry.data)

  agent.inbox.append('next-turn', message('m1'))
  agent.inbox.append('next-turn', message('m2'))
  agent.inbox.splice('next-turn', -1, 1.9, [])
  assert.deepEqual(splices().at(-1), { target: 'next-turn', start: 1, removedCount: 1, inserted: [], outcome: 'canceled' })
  assert.deepEqual(agent.inbox.nextTurn.map(item => item.id), ['m1'])

  const before = splices().length
  assert.throws(() => agent.inbox.append('next-step', message('m1')), /already pending/)
  assert.equal(splices().length, before, 'a refused splice records nothing')
  assert.deepEqual(agent.inbox.nextStep, [])
})

test('a rejected splice cannot corrupt the pending index or publish a discard', async t => {
  const { ctx, session } = context()
  const mirror = await publishMirror(ctx, { id: 'remote-1', cwd: '/mirror/x', createSource: source })
  t.after(() => mirror.dispose())
  const { inbox } = mirror.agent
  const original = message(randomUUID())
  inbox.append('next-step', original)
  let discarded = 0
  ctx.on('agent/inbox/discarded', () => { discarded++ })
  const append = session.append
  session.append = () => { throw new Error('not writable') }
  assert.throws(() => inbox.replace(original.id, message(randomUUID())), /not writable/)
  assert.deepEqual(inbox.nextStep, [original])
  assert.equal(discarded, 0)
  session.append = append
  assert.equal(inbox.remove(original.id), true)
  assert.equal(discarded, 1)
})

test('ownership spans announcement through detach; simultaneous teardown preserves all cleanup failures', async () => {
  const { ctx, calls, names } = context()
  const gate = Promise.withResolvers()
  ctx.get('agents').register = () => async () => {
    calls.push(['unregister'])
    await gate.promise
    throw new Error('unregister failed')
  }
  ctx.get('sessions').enter = () => () => { calls.push(['detach']); throw new Error('detach failed') }
  const mirror = await publishMirror(ctx, {
    id: 'remote-1', cwd: '/mirror/x', onOwnership: (_, value) => calls.push([value ? 'owned' : 'released']),
    createSource: () => ({ cancel: () => calls.push(['cancel']) }),
  })
  mirror.agent.ctx.effect(() => () => calls.push(['scope-disposed']))
  mirror.agent.setRunning(true)
  const first = mirror.dispose()
  assert.equal(mirror.dispose(), first)
  gate.resolve()
  await assert.rejects(first, error => {
    assert.deepEqual(error.errors.map(item => item.message), ['unregister failed', 'detach failed'])
    return true
  })
  assert.deepEqual(names(), ['prepare', 'owned', 'announce', 'unregister', 'detach', 'released', 'scope-disposed'])
})

test('a setup failure retains its cause even when cleanup fails', async () => {
  const { ctx } = context()
  const owners = []
  ctx.get('sessions').announce = () => { throw new Error('announce failed') }
  ctx.get('sessions').enter = () => () => { throw new Error('detach failed') }
  await assert.rejects(publishMirror(ctx, {
    id: 'remote-1', cwd: '/mirror/x', createSource: source, onOwnership: (_, owned) => owners.push(owned),
  }), error => error.cause.message === 'announce failed' && error.errors[1].message === 'detach failed')
  assert.deepEqual(owners, [true, false])
})
