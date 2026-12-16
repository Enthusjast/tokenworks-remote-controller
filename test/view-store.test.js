import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { ViewStore } from '../src/view-store.ts'

const snapshot = (scope, revision) => ({
  account: { signedIn: true, name: 'owner' }, scope, revision, localWorkspaces: ['local'], hosts: [{ id: 'target' }],
  loginAttempt: { mode: 'manual', expiresAt: 123456 },
  connections: [{ phase: 'connected', scope: `${scope}-connection`, workspaces: ['remote'], mirror: { state: 'ready', sessions: [] } }],
})
function polling(t, view) {
  const document = new EventTarget()
  const window = Object.assign(new EventTarget(), { setTimeout, clearTimeout })
  Object.assign(globalThis, { document, window })
  const store = new ViewStore({ view })
  t.after(() => {
    store.dispose()
    delete globalThis.document
    delete globalThis.window
    assert.equal(getEventListeners(window, 'online').length, 0)
    assert.equal(getEventListeners(document, 'visibilitychange').length, 0)
  })
  return store
}

test('a failed poll retains manual login and navigation; recovery requests a full snapshot', async t => {
  const revisions = []
  const original = snapshot('first', 3)
  const replies = [{ ok: true, value: original }, { ok: false, error: { code: 'network' } }, { ok: true, value: snapshot('first', 4) }]
  const store = polling(t, async revision => { revisions.push(revision); return replies.shift() })
  await tick()
  const life = store.connectionSignal('remote')
  assert.equal(store.isLocal('local'), true)
  store.refresh()
  await tick()
  assert.equal(store.getSnapshot().view, original)
  assert.equal(store.getSnapshot().failure, 'network')
  assert.equal(store.isLocal('local'), false)
  window.dispatchEvent(new Event('online'))
  await tick()
  assert.deepEqual(revisions, [-1, 3, -1])
  assert.equal(store.getSnapshot().failure, undefined)
  assert.equal(store.connectionSignal('remote'), life)
  assert.equal(life.aborted, false)
})

test('switching computer or losing permission invalidates prior navigation and removes sensitive snapshots', async t => {
  const replies = [{ ok: true, value: snapshot('first', 1) }, { ok: true, value: snapshot('second', 2) },
    { ok: false, error: { code: 'tokenworks-remote-controller/forbidden' } }]
  const store = polling(t, async () => replies.shift())
  await tick()
  const first = store.connectionSignal('remote')
  store.refresh()
  await tick()
  assert.equal(first.aborted, true)
  const second = store.connectionSignal('remote')
  store.refresh()
  await tick()
  assert.equal(second.aborted, true)
  assert.deepEqual(store.getSnapshot(), { view: null, failure: 'forbidden' })
  assert.equal(store.connectionSignal('remote'), undefined)
})

test('focus, visibility and manual refresh share a pending read; unmount cannot resurrect old state', async t => {
  const pending = Promise.withResolvers()
  let calls = 0
  const store = polling(t, () => { calls++; return pending.promise })
  window.dispatchEvent(new Event('focus'))
  document.dispatchEvent(new Event('visibilitychange'))
  store.refresh()
  assert.equal(calls, 1)
  store.dispose()
  pending.resolve({ ok: true, value: snapshot('late', 7) })
  await tick()
  assert.equal(store.getSnapshot().view, null)
  assert.equal(calls, 1)
})
