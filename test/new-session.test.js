import assert from 'node:assert/strict'
import test from 'node:test'
import { openRemote, routeNewSession } from '../src/new-session.ts'

// 官方导航对象的方法在原型上；插件的包装是实例属性，撤销后露出原型方法。
function uiWorkspace({ abortNavigation = false, failOpen = false } = {}) {
  const state = { opened: [], notices: [], known: new Set(), navigations: [] }
  class Navigation {
    openWorkspace(id, beforeOpen) { state.opened.push(`local:${id}`); beforeOpen?.(`local-${id}`); return Promise.resolve('local') }
    openSession(id) { if (failOpen) throw new Error('sessions.retain: unknown session'); state.opened.push(id) }
    notify(notice) { state.notices.push(notice) }
  }
  const ui = Object.assign(new Navigation(), {
    sessions: {
      binding: id => (state.known.has(id) ? { id } : undefined),
      list: { getSnapshot: () => ({ byId: Object.fromEntries([...state.known].map(id => [id, { id }])) }) },
    },
    lifetime: { signal: new AbortController().signal },
    ctx: { layout: { beginNavigation: () => {
      const controller = new AbortController()
      if (abortNavigation) controller.abort()
      state.navigations.push(controller)
      return controller.signal
    } } },
  })
  return { ui, state }
}

const ok = value => ({ ok: true, value })
const failed = message => ({ ok: false, error: { code: 'session/remote-create-failed', message } })

test('a workspace that is not remote keeps the official behaviour', async () => {
  const { ui, state } = uiWorkspace()
  const restore = routeNewSession(ui, async () => ok({ remote: false }))
  assert.equal(await ui.openWorkspace('w-local', undefined, { agentPreset: 'x' }), 'local')
  assert.deepEqual(state.opened, ['local:w-local'])
  restore()
})

test('a remote workspace creates the session on the target computer and opens the mirror', async () => {
  const { ui, state } = uiWorkspace()
  const requests = []
  const drafts = []
  const restore = routeNewSession(ui, async request => {
    requests.push(request)
    setTimeout(() => state.known.add('remote-1'), 60)
    return ok({ remote: true, sessionId: 'remote-1' })
  })
  await ui.openWorkspace('w-remote', id => drafts.push(id))
  assert.deepEqual(requests, [{ workspaceId: 'w-remote' }])
  assert.deepEqual(state.opened, ['remote-1'], 'the mirror is opened and no local session is created')
  assert.deepEqual(drafts, ['remote-1'], 'the draft is prepared on the mirror session')
  restore()
})

test('a refusal from the plugin never falls back to a local session', async () => {
  const { ui, state } = uiWorkspace()
  const restore = routeNewSession(ui, async () => failed('当前没有连接这台电脑'))
  await assert.rejects(ui.openWorkspace('w-remote'), /当前没有连接这台电脑/)
  assert.deepEqual(state.opened, [])
  assert.deepEqual(state.notices, [{ kind: 'createFailed', message: '当前没有连接这台电脑' }])
  restore()
})

test('an unreachable plugin endpoint keeps the official behaviour', async () => {
  const { ui, state } = uiWorkspace()
  const restore = routeNewSession(ui, async () => { throw new Error('gateway/service-unavailable') })
  assert.equal(await ui.openWorkspace('w-local'), 'local')
  assert.deepEqual(state.opened, ['local:w-local'])
  restore()
})

test('a mirror that cannot be opened is reported and never replaced by a local session', async () => {
  const { ui, state } = uiWorkspace({ failOpen: true })
  const restore = routeNewSession(ui, async () => { state.known.add('remote-1'); return ok({ remote: true, sessionId: 'remote-1' }) })
  await assert.rejects(ui.openWorkspace('w-remote'), /没能打开/)
  assert.deepEqual(state.opened, [])
  assert.equal(state.notices.at(-1).kind, 'createFailed')
  restore()
})

test('a navigation started meanwhile cancels opening the new session', async () => {
  const { ui, state } = uiWorkspace({ abortNavigation: true })
  const restore = routeNewSession(ui, async () => { state.known.add('remote-1'); return ok({ remote: true, sessionId: 'remote-1' }) })
  await ui.openWorkspace('w-remote')
  assert.deepEqual(state.opened, [])
  restore()
})

test('the navigation is claimed before the plugin is asked', async () => {
  const { ui, state } = uiWorkspace()
  let navigationsWhenAsked = -1
  const restore = routeNewSession(ui, async () => { navigationsWhenAsked = state.navigations.length; return ok({ remote: false }) })
  await ui.openWorkspace('w-local')
  assert.equal(navigationsWhenAsked, 1, 'the click claims the navigation first, like the official flow')
  restore()
})

test('switching to another chat while the plugin is asked never opens, reports or creates anything', async () => {
  for (const settle of [
    resolve => resolve(ok({ remote: true, sessionId: 'remote-1' })),
    resolve => resolve(ok({ remote: false })),
    resolve => resolve(failed('当前没有连接这台电脑')),
    (resolve, reject) => reject(new Error('gateway/service-unavailable')),
  ]) {
    const { ui, state } = uiWorkspace()
    const { promise: asked, resolve, reject } = Promise.withResolvers()
    const restore = routeNewSession(ui, () => asked)
    const pending = ui.openWorkspace('w-remote')
    state.navigations[0].abort()
    settle(resolve, reject)
    await pending
    assert.deepEqual(state.opened, [], 'nothing is opened and no local session is created')
    assert.deepEqual(state.notices, [], 'nothing is reported')
    restore()
  }
})

test('the official method is restored and is never asked without a workspace id', async () => {
  const { ui, state } = uiWorkspace()
  const original = ui.openWorkspace
  let asked = 0
  const restore = routeNewSession(ui, async () => { asked += 1; return ok({ remote: false }) })
  assert.equal(Object.hasOwn(ui, 'openWorkspace'), true)
  await ui.openWorkspace(undefined)
  assert.equal(asked, 0)
  assert.deepEqual(state.opened, ['local:undefined'])
  assert.deepEqual(state.navigations, [], 'no navigation is claimed without a workspace id')
  restore()
  assert.equal(ui.openWorkspace, original)
  assert.equal(Object.hasOwn(ui, 'openWorkspace'), false)
})

test('the wrapper is removed through a service proxy that never returns the same function twice', async () => {
  const { ui, state } = uiWorkspace()
  // Cordis 的服务代理：读到的函数属性每次都是新的包装，按身份比较永远不成立。
  const proxied = new Proxy(ui, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      return new Proxy(value, { apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg === proxied ? target : thisArg, args) })
    },
  })
  let asked = 0
  const restore = routeNewSession(proxied, async () => { asked += 1; return ok({ remote: false }) })
  assert.equal(await proxied.openWorkspace('w-local'), 'local')
  assert.equal(asked, 1, 'the wrapper is in effect')
  restore()
  assert.equal(await proxied.openWorkspace('w-local'), 'local')
  assert.equal(asked, 1, 'after the cleanup the official method runs without asking the plugin')
  assert.deepEqual(state.opened, ['local:w-local', 'local:w-local'])
})

test('a wrapper installed by someone else afterwards is left alone; an earlier own method is restored', async () => {
  const { ui } = uiWorkspace()
  const restore = routeNewSession(ui, async () => ok({ remote: false }))
  const other = function other() { return Promise.resolve('other') }
  ui.openWorkspace = other
  restore()
  assert.equal(ui.openWorkspace, other)

  const own = function own() { return Promise.resolve('own') }
  Object.defineProperty(ui, 'openWorkspace', { value: own, configurable: true, writable: true })
  const second = routeNewSession(ui, async () => ok({ remote: false }))
  second()
  assert.equal(Object.getOwnPropertyDescriptor(ui, 'openWorkspace').value, own)
})

test('the navigation signal comes from the injected layout service', async () => {
  const { ui, state } = uiWorkspace()
  ui.ctx = { layout: { beginNavigation() { throw new Error('the plugin scope must not read the service context') } } }
  const controller = new AbortController()
  let begun = 0
  const restore = routeNewSession(ui, async () => { controller.abort(); return ok({ remote: true, sessionId: 'remote-1' }) }, () => { begun += 1; return controller.signal })
  await ui.openWorkspace('w-remote')
  assert.equal(begun, 1)
  assert.deepEqual(state.navigations, [], 'the service context is not read')
  assert.deepEqual(state.opened, [], 'the cancelled navigation opens nothing')
  restore()
})

test('known local workspaces skip both the plugin call and extra navigation, but changes take effect on the next click', async () => {
  const { ui, state } = uiWorkspace()
  const requests = []
  const knownLocal = new Set(['workspace'])
  const restore = routeNewSession(ui, async ({ workspaceId }) => {
    requests.push(workspaceId)
    return failed('离线')
  }, undefined, id => knownLocal.has(id))
  const drafts = []
  await ui.openWorkspace('workspace', id => drafts.push(id))
  assert.deepEqual(drafts, ['local-workspace'])
  assert.deepEqual(state.navigations, [])
  knownLocal.clear()
  await assert.rejects(ui.openWorkspace('workspace'), /离线/)
  await assert.rejects(ui.openWorkspace('unknown'), /离线/)
  assert.deepEqual(requests, ['workspace', 'unknown'])
  assert.deepEqual(state.opened, ['local:workspace'])
  restore()
})

function observeList(ui) {
  const listeners = new Set()
  ui.sessions.list.subscribe = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  return listeners
}

test('the DSH list subscription opens a published session and is immediately released', async () => {
  const { ui, state } = uiWorkspace()
  const listeners = observeList(ui)
  const opening = openRemote(ui, 'remote-1')
  assert.equal(listeners.size, 1)
  for (const notify of listeners) notify()
  assert.equal(listeners.size, 1)
  state.known.add('remote-1')
  for (const notify of listeners) notify()
  assert.equal(listeners.size, 0)
  await opening
  assert.deepEqual(state.opened, ['remote-1'])
})

test('navigation, disconnect and plugin unload stop an in-flight list wait without opening or notifying', async () => {
  for (const source of ['navigation', 'disconnect', 'unload', 'workspace']) {
    const { ui, state } = uiWorkspace()
    const listeners = observeList(ui)
    const disconnected = new AbortController()
    const workspace = new AbortController()
    ui.lifetime.signal = workspace.signal
    const restore = routeNewSession(ui, async () => ok({ remote: true, sessionId: 'new' }), undefined, undefined, () => disconnected.signal)
    const pending = ui.openWorkspace('w-remote')
    await Promise.resolve()
    assert.equal(listeners.size, 1)
    if (source === 'unload') restore()
    if (source === 'disconnect') disconnected.abort()
    if (source === 'navigation') state.navigations[0].abort()
    if (source === 'workspace') workspace.abort()
    assert.equal(listeners.size, 0, source)
    await pending
    assert.deepEqual(state.opened, [])
    assert.deepEqual(state.notices, [])
    restore()
  }
})

test('list synchronization timeout reports an existing remote session without initializing its draft or creating locally', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { ui, state } = uiWorkspace()
  const listeners = observeList(ui)
  const drafts = []
  const pending = openRemote(ui, 'pending', undefined, id => drafts.push(id))
  t.mock.timers.tick(5000)
  await assert.rejects(pending, /已存在.*同步超时/)
  assert.equal(listeners.size, 0)
  assert.deepEqual(drafts, [])
  assert.deepEqual(state.opened, [])
  assert.match(state.notices[0].message, /同步超时/)
})

test('an incomplete remote creation response never triggers the official local creator', async () => {
  const { ui, state } = uiWorkspace()
  const restore = routeNewSession(ui, async () => ok({ remote: true }))
  await assert.rejects(ui.openWorkspace('w-remote'), /未返回新会话标识/)
  assert.deepEqual(state.opened, [])
  restore()
})

test('out-of-order hot reload cannot restore a disposed router', async () => {
  const { ui, state } = uiWorkspace()
  const original = ui.openWorkspace
  const removeFirst = routeNewSession(ui, async () => failed('已卸载'))
  const removeNext = routeNewSession(ui, async () => ok({ remote: false }))
  removeFirst()
  assert.equal(await ui.openWorkspace('w-local'), 'local')
  removeNext()
  assert.equal(ui.openWorkspace, original)
  assert.deepEqual(state.opened, ['local:w-local'])
})
