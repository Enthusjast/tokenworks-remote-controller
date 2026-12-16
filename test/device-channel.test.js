import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { channelCore } from '../lib/channel-core.js'
import { DeviceChannel } from '../lib/device-channel.js'
import { newIdentity } from '../lib/device-store.js'
import { decodePlaintextFrame, encodePlaintextFrame } from '../vendor/companion-protocol/index.js'

const capabilities = ['sessions.list', 'sessions.search', 'sessions.prompt', 'sessions.follow', 'attachments.image']
const limits = { maxPromptChars: 2, maxFrameBytes: 512, maxAttachmentBytes: 128 * 1024 }
const image = { width: 2, height: 1, mediaType: 'image/png' }
const noBody = new Uint8Array()
const remove = id => ({ t: 'evt', sub: 1, event: 'session.remove', data: { id } })
const response = (id, result) => ({ t: 'res', id, ok: true, result })

// Exercise the real ws, Noise NK, fragmentation and companion codec boundaries
// without requiring a school deployment, desktop bridge or credentials.
async function connect(t, options = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const config = { relayUrl: `http://127.0.0.1:${server.address().port}/` }
  const key = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' })
  const host = { id: randomBytes(32).toString('base64url'), channelKey: Buffer.from(key.x, 'base64url') }
  const device = newIdentity()
  const abort = new AbortController()
  const ended = Promise.withResolvers()
  const errors = []
  const channel = new DeviceChannel(config.relayUrl, abort.signal, ended.resolve, error => errors.push(error))
  const codes = []
  const handshake = channel.handshake({ config, host, device, ticket: 'ticket', version: '1', platform: 'desktop',
    enroll: !!options.pending, onPairing: code => { codes.push(code) } })
  const [ws] = await once(server, 'connection')
  const incoming = on(ws, 'message')
  const receive = async () => (await incoming.next()).value[0]
  const core = channelCore()
  const decoder = new core.FrameDecoder(1_048_576, 20 * 1024 * 1024)
  let transport
  t.after(async () => {
    channel.close()
    await incoming.return()
    ws.terminate()
    await new Promise(resolve => server.close(resolve))
    decoder.free()
    transport?.free()
  })
  assert.equal(JSON.parse(await receive()).t, 'auth')
  ws.send(JSON.stringify({ t: 'challenge', nonce: randomBytes(32).toString('base64url') }))
  const connect = JSON.parse(await receive())
  assert.equal(connect.deviceId, device.deviceId)
  assert.equal(connect.channel, 2)
  assert.equal(connect.protocol, 'tokenworks-relay/1')
  if (options.decline) {
    ws.send(JSON.stringify({ t: 'rejected', reason: options.decline }))
    await assert.rejects(handshake, { code: options.decline, stage: 'connection' })
    assert.deepEqual(codes, [])
    return
  }
  ws.send(JSON.stringify({ t: 'open' }))
  const noise = new core.HostHandshake(host.id, Buffer.from(key.d, 'base64url'))
  noise.readMessage1(await receive())
  ws.send(noise.writeMessage2())
  const hash = noise.handshakeHash()
  transport = noise.intoTransport()

  async function read() {
    let frame
    while (!frame) frame = decoder.push(transport.decrypt(await receive()))
    try { return { header: frame.header, body: frame.body } } finally { frame.free() }
  }
  async function request() {
    const { header, body } = await read()
    return decodePlaintextFrame(header, body, { direction: 'c2h' })
  }
  function send(header, body = noBody) {
    for (const chunk of core.encodeFrame(header, body, 1_048_576, 20 * 1024 * 1024)) ws.send(transport.encrypt(chunk))
  }
  const raw = (frame, body) => send(Buffer.from(JSON.stringify(frame)), body)
  function succeed(req, result, body = noBody) {
    const { header } = encodePlaintextFrame(response(req.id, result), body, { direction: 'h2c', responseMethod: req.method })
    send(header, body)
  }
  assert.equal(JSON.parse(Buffer.from((await read()).header)).t, options.pending ? 'enroll' : 'auth')
  if (options.pending) {
    raw({ t: 'enroll-pending', ...options.pending })
    if (options.invalid) {
      const closed = once(ws, 'close')
      await assert.rejects(handshake, { code: 'protocol-error' })
      assert.equal((await closed)[0], 4400)
      assert.deepEqual(codes, [])
      return
    }
  }
  raw({ t: 'ready', deviceId: device.deviceId })
  await handshake
  if (options.pending) assert.deepEqual(codes, [core.pairingCode(hash, device.publicRaw, Buffer.from(options.pending.nonce, 'base64url'))])
  if (options.beforeStart) return { channel, ws, raw, ended: ended.promise }
  if (options.timers) t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  channel.start(options.onEvent ?? (() => {}))
  const negotiated = channel.hello('local', '1', 'desktop')
  const { frame } = await request()
  assert.equal(frame.method, 'hello')
  for (const capability of capabilities) assert.ok(frame.params.capabilities.includes(capability))
  succeed(frame, { major: 1, minor: 0, time: 0, host: { name: 'host', productVersion: '1', platform: 'linux' },
    limits: { ...limits, ...options.limits }, capabilities: options.capabilities ?? capabilities })
  const hello = await negotiated
  return { channel, hello, ws, request, raw, succeed, ended: ended.promise, errors, abort }
}

test('v2 uses the host challenge for the displayed code and does not downgrade after rejection', async t => {
  await connect(t, { decline: 'channel-version' })
  await connect(t, { pending: { nonce: randomBytes(32).toString('base64url') }, beforeStart: true })
})

test('missing, malformed, padded or wrong-length pairing nonces close the connection without displaying a code', async t => {
  const value = randomBytes(32).toString('base64url')
  for (const nonce of [undefined, null, 'not+base64/', value + '=', value.slice(0, -1), value + 'A']) {
    await connect(t, { pending: { nonce }, invalid: true })
  }
})

test('unaddressable open subscriptions are released by closing, with automatic recovery only for unbounded deltas', async t => {
  for (const resume of [false, true]) {
    const { channel, request, raw, ended, ws } = await connect(t)
    const closed = once(ws, 'close')
    const opening = channel.request('sessions.open', { sessionId: 'chat', limit: 1, ...(resume && { sinceSeq: 5 }) })
    const { frame } = await request()
    raw({ t: 'res', id: frame.id, ok: false, error: { code: 'bad-request', message: '$.header: header exceeds 1048576 bytes' } })
    await assert.rejects(opening, { code: 'too-large' })
    assert.equal((await ended).code, resume ? 'disconnected' : 'too-large')
    await closed
  }
})

test('only header overflow is normalized to too-large, not other bridge validation errors', async t => {
  const { channel, request, raw } = await connect(t)
  for (const [message, code] of [['$.header: header exceeds 1048576 bytes', 'too-large'], ['Invalid request', 'bad-request']]) {
    const listing = channel.request('sessions.list')
    const { frame } = await request()
    raw({ t: 'res', id: frame.id, ok: false, error: { code: 'bad-request', message } })
    await assert.rejects(listing, { code })
  }
})

test('negotiated limits gate requests locally without breaking a working connection', async t => {
  const { channel, hello, request, succeed } = await connect(t, { capabilities: [...capabilities, 'future'] })
  const { capabilities: negotiated, ...effectiveLimits } = hello
  assert.deepEqual(effectiveLimits, limits)
  assert.deepEqual(new Set(negotiated), new Set(capabilities))
  assert.throws(() => channel.request('questions.watch'), { code: 'not-supported' })
  assert.throws(() => channel.request('sessions.search', { query: '甲'.repeat(160) }), { code: 'too-large' })
  const prompt = text => channel.request('sessions.prompt', { requestId: randomUUID(), mode: 'queue', sessionId: 's', parts: [{ type: 'text', text }] })
  assert.throws(() => prompt('一二三'), { code: 'too-large' })
  const accepted = prompt('𠮷二')
  const { frame } = await request()
  assert.equal(frame.params.parts[0].text, '𠮷二')
  succeed(frame, { accepted: true })
  assert.deepEqual(await accepted, { accepted: true })
  assert.equal(channel.metrics.pending_requests, 0)
})

test('hello clamps oversized limits and a zero body limit disables both image directions', async t => {
  const { hello } = await connect(t, { limits: { maxPromptChars: 1e8, maxFrameBytes: 1e8, maxAttachmentBytes: 1e8 } })
  assert.equal(hello.maxFrameBytes, 1_048_576)
  assert.equal(hello.maxAttachmentBytes, 20 * 1024 * 1024)
  assert.equal(hello.maxPromptChars, 100_000)
  const disabled = await connect(t, { limits: { maxAttachmentBytes: 0 } })
  assert.ok(!disabled.hello.capabilities.includes('attachments.image'))
  assert.throws(() => disabled.channel.download('a', 'full'), { code: 'not-supported' })
  assert.throws(() => disabled.channel.upload({}, Uint8Array.of(1)), { code: 'not-supported' })
})

test('fragmented binary bodies and out-of-order RPC responses correlate over Noise', async t => {
  const { channel, request, succeed } = await connect(t)
  const bytes = randomBytes(limits.maxAttachmentBytes)
  const params = { ...image, size: bytes.length, name: 'image', requestId: randomUUID() }
  assert.throws(() => channel.upload({ ...params, size: bytes.length + 1 }, bytes), { code: 'too-large' })
  assert.throws(() => channel.upload(params, bytes.subarray(1)), { code: 'bad-request' })
  const uploaded = channel.upload(params, bytes)
  const downloaded = channel.download('opaque', 'full')
  assert.equal(channel.metrics.active_uploads, 1)
  assert.equal(channel.metrics.active_downloads, 1)
  const put = await request()
  const get = await request()
  assert.deepEqual(put.frame.params, params)
  assert.deepEqual(Buffer.from(put.body), bytes)
  assert.deepEqual(get.frame.params, { attachmentId: 'opaque', variant: 'full' })
  succeed(get.frame, { ...image, size: bytes.length }, bytes)
  succeed(put.frame, { attachmentId: 'uploaded' })
  assert.deepEqual(Buffer.from((await downloaded).body), bytes)
  assert.deepEqual(await uploaded, { attachmentId: 'uploaded' })
  assert.equal(channel.metrics.pending_requests, 0)
  assert.equal(channel.metrics.uploaded_bytes, bytes.length)
  assert.equal(channel.metrics.downloaded_bytes, bytes.length)
})

test('sub registration precedes events; consumer exceptions do not end reception', async t => {
  const seen = []
  const { channel, request, succeed, raw, errors } = await connect(t, { onEvent(frame) {
    seen.push(frame.data.id)
    if (frame.data.id === '1') throw new Error('consumer')
    if (frame.data.id === '2') return Promise.reject(new Error('async consumer'))
  } })
  const watch = channel.request('sessions.watch', {}, result => seen.push(result.sub))
  succeed((await request()).frame, { sub: 1 })
  for (const id of ['1', '2', '3']) raw(remove(id))
  await watch
  const after = channel.request('ping')
  succeed((await request()).frame, { time: 99 })
  await after
  assert.deepEqual(seen, [1, '1', '2', '3'])
  assert.deepEqual(errors.map(error => error.message), ['consumer', 'async consumer'])
  assert.equal(channel.metrics.event_errors, 2)
})

for (const [name, invalid] of [
  ['wrong direction', (send, id) => send({ t: 'req', id, method: 'ping' })],
  ['malformed result', (send, id) => send(response(id, { time: -1 }))],
  ['illegal response body', (send, id) => send(response(id, { time: 1 }), Uint8Array.of(1))],
  ['illegal event body', send => send(remove('s'), Uint8Array.of(1))],
  ['oversized header', send => send(remove('s'.repeat(limits.maxFrameBytes)))],
  ['wrong download length', (send, id) => send(response(id, { ...image, size: 2 }), Uint8Array.of(1))],
  ['oversized download', (send, id) => send(response(id, { ...image, size: 100 }), Buffer.alloc(100))],
]) {
  test(`protocol error closes and rejects pending requests: ${name}`, async t => {
    const { channel, request, raw, ended } = await connect(t, { limits: { maxAttachmentBytes: 50 } })
    const pending = name.includes('download') ? channel.download('image', 'full') : channel.request('ping')
    invalid(raw, (await request()).frame.id)
    await assert.rejects(pending, { code: 'protocol-error' })
    assert.equal((await ended).code, 'protocol-error')
    assert.equal(channel.metrics.pending_requests, 0)
  })
}

test('a burst of tiny messages before the consumer starts cannot grow the queue indefinitely', async t => {
  const { channel, ws, raw, ended } = await connect(t, { beforeStart: true })
  for (let i = 0; i < 1024; i++) raw(remove(String(i)))
  ws.ping()
  await once(ws, 'pong')
  assert.equal(channel.metrics.queued_messages, 1024)
  assert.ok(channel.metrics.queued_bytes > 0)
  raw(remove('overflow'))
  assert.equal((await ended).code, 'protocol-error')
  assert.equal(channel.metrics.queued_messages, 0)
  assert.equal(channel.metrics.queued_bytes, 0)
})

test('relay idle closure is transient and rejects all outstanding RPCs', async t => {
  const { channel, ws, ended } = await connect(t)
  const requests = Array.from({ length: 64 }, () => channel.request('sessions.list'))
  assert.throws(() => channel.request('sessions.list'), { code: 'busy' })
  ws.close(4408)
  await Promise.all(requests.map(request => assert.rejects(request, { code: 'connection-timeout' })))
  assert.equal((await ended).code, 'connection-timeout')
  assert.equal(channel.metrics.pending_requests, 0)
})

test('lost replies leave submitted prompts uncertain, unlike a refusal or an unrelated query', async t => {
  const { channel, request, raw, ws } = await connect(t, { timers: true })
  const send = () => channel.request('sessions.prompt', { requestId: randomUUID(), mode: 'queue', sessionId: 's', parts: [{ type: 'text', text: 'hi' }] })
  const first = send()
  const { frame } = await request()
  raw({ t: 'res', id: frame.id, ok: false, error: { code: 'forbidden', message: 'not allowed' } })
  await assert.rejects(first, error => error.code === 'forbidden' && !error.uncertain)
  const delayed = send()
  await request()
  t.mock.timers.tick(30_000)
  await assert.rejects(delayed, { code: 'request-timeout', uncertain: true })
  const interrupted = send()
  const list = channel.request('sessions.list')
  const results = Promise.all([assert.rejects(interrupted, { uncertain: true }), assert.rejects(list, error => !error.uncertain)])
  while ((await request()).frame.method !== 'sessions.list') { /* idle ping may precede the two RPCs */ }
  ws.close(4408)
  await results
})

test('a final encrypted revocation wins over generic relay closure', async t => {
  const { channel, raw, ws, ended } = await connect(t)
  const pending = channel.request('ping')
  raw({ t: 'revoked' })
  ws.close(4403)
  await assert.rejects(pending, { code: 'revoked' })
  assert.equal((await ended).code, 'revoked')
})

test('idle heartbeats close only after two unanswered probes, and clear all pending state', async t => {
  const { channel, request, ended } = await connect(t, { timers: true })
  t.mock.timers.tick(30_000)
  assert.equal((await request()).frame.method, 'ping')
  t.mock.timers.tick(30_000)
  assert.equal((await request()).frame.method, 'ping')
  assert.equal(channel.metrics.heartbeat_failures, 1)
  t.mock.timers.tick(30_000)
  assert.equal((await ended).code, 'connection-timeout')
  assert.equal(channel.metrics.heartbeat_failures, 2)
  assert.equal(channel.metrics.pending_requests, 0)
  t.mock.timers.tick(90_000)
  assert.equal(channel.metrics.request_timeouts, 2)
})

test('ordinary traffic suppresses idle ping, a late download is discarded, uncertain subscriptions require reconnect', async t => {
  const { channel, request, succeed, ended } = await connect(t, { timers: true })
  const first = channel.request('ping')
  t.mock.timers.tick(20_000)
  succeed((await request()).frame, { time: 1 })
  await first
  const download = channel.download('old', 'thumb')
  const get = (await request()).frame
  t.mock.timers.tick(10_000)
  assert.equal(channel.metrics.pending_requests, 1)
  t.mock.timers.tick(20_000)
  await assert.rejects(download, { code: 'request-timeout' })
  succeed(get, { ...image, size: 2 }, Uint8Array.of(1, 2))
  const second = channel.request('ping')
  succeed((await request()).frame, { time: 2 })
  assert.deepEqual(await second, { time: 2 })
  assert.equal(channel.metrics.downloaded_bytes, 0)
  const watch = channel.request('sessions.watch')
  await request()
  t.mock.timers.tick(30_000)
  await assert.rejects(watch, { code: 'request-timeout' })
  assert.equal((await ended).code, 'request-timeout')
})

test('aborting closes the channel and leaves no pending timeout or heartbeat', async t => {
  const { channel, abort, ended } = await connect(t, { timers: true })
  const pending = channel.request('sessions.list')
  abort.abort()
  await assert.rejects(pending, { code: 'cancelled' })
  t.mock.timers.tick(120_000)
  assert.equal(channel.metrics.pending_requests, 0)
  assert.equal(channel.metrics.request_timeouts, 0)
  assert.equal((await ended).code, 'cancelled')
})
