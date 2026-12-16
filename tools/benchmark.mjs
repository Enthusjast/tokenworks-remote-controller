import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeRuntime } from '../test/native-runtime.js'
import { routeNewSession } from '../src/new-session.ts'

// Microbenchmark only: no network service, user data, credentials or real remote jobs.
const runtime = await nativeRuntime()
const host = { id: 'bench', name: 'bench' }
const times = {}
const ms = start => Math.round((performance.now() - start) * 100) / 100
const p95 = samples => samples.sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]
async function sample(count, history, latency) {
  const summaries = Array.from({ length: count }, (_, i) => ({ id: `s${i}`, title: `session ${i}`, state: 'idle', workspaceId: 'w', updatedAt: i }))
  const items = Array.from({ length: history }, (_, i) => ({ kind: 'assistant-message', id: `i${i}`, turnId: `t${i}`, seq: i + 1, rev: 1, streaming: false, text: 'A short message.' }))
  const subs = new Set()
  let sub = 0, active = 0, peak = 0
  const channel = { async request(method, params, accept) {
    let result
    switch (method) {
      case 'workspaces.list': result = { items: [{ id: 'w', title: 'workspace' }] }; break
      case 'sessions.list': result = { items: summaries }; break
      case 'sessions.watch': result = { sub: ++sub }; break
      case 'sessions.open':
        peak = Math.max(peak, ++active)
        if (latency) await delay(latency)
        active--
        result = { sub: ++sub, summary: summaries.find(s => s.id === params.sessionId), mode: 'snapshot',
          items: items.slice(-params.limit), hasMore: items.length > params.limit }
        break
      case 'sessions.page': {
        if (latency) await delay(latency)
        const earlier = items.filter(item => item.seq < params.beforeSeq)
        result = { items: earlier.slice(-params.limit), hasMore: earlier.length > params.limit }
        break
      }
      case 'unsubscribe': subs.delete(params.sub); return {}
      default: throw new Error(method)
    }
    if (result.sub) subs.add(result.sub)
    accept?.(result)
    return result
  } }
  const mirror = runtime.createMirror()
  const started = performance.now()
  await mirror.start({ channel, host, hello: { capabilities: ['workspaces.list', 'sessions.list', 'sessions.follow', 'sessions.prompt'] } })
  const first = ms(started)
  await mirror.ready()
  const all = ms(started)
  const status = mirror.status()
  assert.equal(status.loaded, count)
  assert.equal(subs.size, count + 1)
  assert.ok(peak <= 4)
  if (history) {
    const agent = runtime.agents.get(status.sessions[0].localId)
    let start = performance.now()
    const samples = []
    runtime.ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.chunk?.type === 'text-delta') samples.push(ms(start))
    })
    agent.applyItem({ id: 's', rev: 1, seq: history + 1, turnId: 'stream', kind: 'assistant-message', streaming: true, text: '' })
    for (let n = 0; n < 150; n++) {
      if (n % 30 === 0) start = performance.now()
      agent.applyDelta({ id: 's', n, append: 'x' })
      if ((n + 1) % 30 === 0) await delay(27)
    }
    agent.applyItem({ id: 's', rev: 2, seq: history + 1, turnId: 'stream', kind: 'assistant-message', streaming: false, text: 'x'.repeat(150) })
    agent.setRunning(false)
    assert.ok(samples.length && samples.length < 150)
    times.stream_batch_p95_ms = p95(samples)
    times.stream_frames = samples.length
  }
  const stopping = performance.now()
  await mirror.stop()
  const stopped = ms(stopping)
  for (const session of status.sessions) {
    assert.equal(runtime.agents.get(session.localId), undefined)
    assert.equal(runtime.sessions.get(session.localId), undefined)
  }
  assert.equal(subs.size, 0)
  assert.equal(mirror.sessions.length, 0)
  return { first, all, stopped, peak }
}
try {
  const latency = 100
  Object.assign(times, await sample(20, 50, latency))
  const start = performance.now()
  for (let i = 0; i < 100; i++) await sample(1, 0, 0)
  times.cycles_100_ms = ms(start)
  times.residual_subscriptions = times.residual_mirrors = 0
  const local = { async openWorkspace(id) { return id } }
  const restore = routeNewSession(local, () => assert.fail('unnecessary RPC'), undefined, () => true)
  const elapsed = []
  for (let i = 0; i < 100; i++) {
    const before = performance.now()
    assert.equal(await local.openWorkspace('local'), 'local')
    elapsed.push(ms(before))
  }
  restore()
  times.local_route_p95_ms = p95(elapsed)
  times.bundle_bytes = (await stat(new URL('../lib/client.js', import.meta.url))).size
  console.log(`Native DSH · 20 sessions × 50 items · simulated ${latency}ms open latency · timings in ms`, times)
} finally { await runtime.dispose() }
