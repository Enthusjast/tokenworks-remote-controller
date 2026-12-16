import WebSocket from 'ws'
import { checkPromptLength, MAX_ATTACHMENT_BYTES } from './attachments.js'
import { channelCore } from './channel-core.js'
import { ControllerError } from './issuer.js'
import { decodeBase64url, websocketUrl } from './util.js'
import { capabilityFor, DEFAULT_MAX_FRAME_BYTES, encodePlaintextFrame, ProtocolValidationError, validateFrame } from '../vendor/companion-protocol/index.js'

const PRE_HELLO = 64 * 1024
const MAX_BACKLOG = 16 * 1024 * 1024
const MAX_QUEUED_MESSAGES = 1024
const MAX_PENDING = 64
const HEARTBEAT_MS = 30_000
const REQUEST_MS = 30_000
const byteLength = data => typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
const EMPTY = new Uint8Array()
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const CHANNEL_VERSION = 2
const CHANNEL = `tokenworks-channel/${CHANNEL_VERSION}`
const RELAY = 'tokenworks-relay/1'
const CAPABILITIES = ['workspaces.list', 'sessions.list', 'sessions.search', 'sessions.follow', 'sessions.create', 'sessions.prompt', 'sessions.cancel', 'approvals', 'questions', 'attachments.image', 'models.select']
const mutating = new Set(['sessions.prompt', 'sessions.create'])
const REJECTIONS = new Set(['unknown-device', 'bad-signature', 'bad-ticket', 'declined', 'timeout', 'busy', 'enroll-blocked', 'enroll-limited', 'device-limit', 'blocked', 'upgrade-required', 'channel-version', 'unavailable'])
const RPC_ERRORS = new Set(['bad-request', 'version-unsupported', 'not-supported', 'not-found', 'already-resolved', 'conflict', 'too-large', 'forbidden', 'agent-unavailable', 'rate-limited', 'internal'])
const failure = (code, stage = 'connection') => new ControllerError(code, stage)
const terminated = code => failure(({
  4400: 'protocol-error', 4401: 'ticket-rejected', 4403: 'access-denied', 4404: 'host-offline',
  4408: 'connection-timeout', 4426: 'upgrade-required', 4429: 'rate-limited',
})[code] ?? 'disconnected')

function rejected(frame, enroll = false) {
  if (frame?.t === 'revoked') return failure('revoked')
  if (frame?.t === 'host-offline') return failure('host-offline')
  if (frame?.t !== 'rejected') return undefined
  const code = enroll && frame.reason === 'bad-signature' ? 'desktop-enroll-rejected' : frame.reason
  return failure(REJECTIONS.has(frame.reason) || code === 'desktop-enroll-rejected' ? code : 'access-denied')
}

// Only this class owns socket and Noise state. Each message has exactly one consumer.
export class DeviceChannel {
  #ws
  #queue = []
  #head = 0
  #bytes = 0
  #waiting
  #abort
  #closed
  #transport
  #frameDecoder
  #limits = { maxHeaderBytes: PRE_HELLO, maxAttachmentBytes: 0 }
  #id = 0
  #pending = new Map()
  #late = new Map()
  #outbox = new Map()
  #outboundBytes = 0
  #writing
  #hello
  #heartbeat
  #metrics = { last_receive_ms: 0, heartbeat_failures: 0, heartbeat_rtt_ms: 0, request_timeouts: 0,
    event_errors: 0, uploaded_bytes: 0, downloaded_bytes: 0, prompt_ack_ms: 0 }
  #signal
  #onEnd
  #onEventError

  constructor(relayUrl, signal, onEnd, onEventError) {
    signal.throwIfAborted()
    this.#signal = signal
    this.#onEnd = onEnd
    this.#onEventError = onEventError
    this.#ws = new WebSocket(websocketUrl(relayUrl, 'v1/device'), {
      handshakeTimeout: 10_000, maxPayload: 65_535, followRedirects: false, perMessageDeflate: false,
    })
    // Process the final encrypted frame before interpreting the relay close code.
    this.#ws.on('message', (bytes, binary) => {
      if (!binary && bytes.length > 16_384) return this.close(failure('protocol-error'))
      try { this.#push(binary ? bytes : decoder.decode(bytes)) }
      catch { this.close(failure('protocol-error')) }
    })
    this.#ws.on('error', () => { /* The close event settles open/reads/requests. */ })
    this.#ws.once('close', code => setImmediate(() => this.#finish(terminated(code))))
    this.#abort = () => this.close(failure('cancelled'))
    signal.addEventListener('abort', this.#abort, { once: true })
  }

  get metrics() {
    let active_uploads = 0, active_downloads = 0
    for (const pending of this.#pending.values()) {
      if (pending.method === 'attachments.put') active_uploads++
      if (pending.method === 'attachments.get') active_downloads++
    }
    return { ...this.#metrics, pending_requests: this.#pending.size, queued_bytes: this.#bytes,
      queued_messages: this.#queue.length - this.#head, active_uploads, active_downloads }
  }

  async handshake({ config, host, device, ticket, enroll, name, version, platform, onPairing }) {
    await this.#opened()
    this.#send(JSON.stringify({ t: 'auth', ticket }))
    const challenge = await this.#control('challenge')
    const nonce = decodeBase64url(challenge.nonce, 32)
    if (!nonce) throw failure('protocol-error')
    const sig = device.sign(Buffer.concat([Buffer.from(`${RELAY} device-connect\0${config.relayUrl}\0${host.id}\0`), nonce]))
    this.#send(JSON.stringify({ t: 'connect', protocol: RELAY, hostId: host.id, deviceId: device.deviceId, channel: CHANNEL_VERSION, sig,
      client: { name: 'tokenworks-remote-controller', platform, version },
      ...(enroll ? { enroll: true, key: device.key } : {}),
    }))
    await this.#control('open')
    const core = channelCore()
    const noise = new core.DeviceHandshake(host.id, host.channelKey)
    let hash
    try {
      this.#send(noise.writeMessage1())
      const message = await this.#next(10_000)
      if (typeof message === 'string') throw failure('protocol-error')
      try { noise.readMessage2(message) } catch { throw failure('handshake-failed') }
      hash = noise.handshakeHash()
      this.#transport = noise.intoTransport()
    } finally { if (!this.#transport) noise.free() }
    this.#frameDecoder = new core.FrameDecoder(PRE_HELLO, 0)
    const proof = device.sign(Buffer.concat([Buffer.from(`${CHANNEL} device-auth\0`), hash]))
    this.#sendFrame(enroll
      ? { t: 'enroll', key: device.key, sig: proof, ticket, name, platform, appVersion: version }
      : { t: 'auth', deviceId: device.deviceId, sig: proof })
    let frame = await this.#encrypted(10_000)
    if (enroll && frame.value?.t === 'enroll-pending') {
      // pairing.md §5.1: never display a code before the peer commits its fresh 32-byte challenge.
      const pairingNonce = decodeBase64url(frame.value.nonce, 32)
      if (!pairingNonce) {
        const error = failure('protocol-error')
        this.close(error)
        throw error
      }
      onPairing(core.pairingCode(hash, device.publicRaw, pairingNonce))
      frame = await this.#encrypted(130_000)
    }
    const error = rejected(frame.value, enroll)
    if (error) throw error
    if (frame.value?.t !== 'ready' || frame.value.deviceId !== device.deviceId) throw failure('protocol-error')
  }

  start(onEvent) {
    void this.#receive(onEvent).catch(error => this.close(error instanceof ControllerError ? error : failure('protocol-error')))
  }

  async hello(name, version, platform) {
    await this.request('hello', {
      supportedMajors: [1], minor: 0, client: { platform, deviceName: name, appVersion: version },
      capabilities: CAPABILITIES, locale: 'zh-CN',
    })
    return this.#hello
  }

  #negotiate(value) {
    if (value.major !== 1) throw failure('upgrade-required')
    const capabilities = CAPABILITIES.filter(capability => value.capabilities.includes(capability)
      && (capability !== 'attachments.image' || value.limits.maxAttachmentBytes > 0))
    const maxFrameBytes = Math.min(DEFAULT_MAX_FRAME_BYTES, value.limits.maxFrameBytes)
    const maxAttachmentBytes = capabilities.includes('attachments.image') ? Math.min(MAX_ATTACHMENT_BYTES, value.limits.maxAttachmentBytes) : 0
    const next = new (channelCore().FrameDecoder)(maxFrameBytes, maxAttachmentBytes)
    this.#frameDecoder.free()
    this.#frameDecoder = next
    this.#limits = { maxHeaderBytes: maxFrameBytes, maxAttachmentBytes }
    this.#hello = Object.freeze({ capabilities: Object.freeze(capabilities), maxFrameBytes, maxAttachmentBytes,
      maxPromptChars: Math.min(100_000, value.limits.maxPromptChars) })
    this.#scheduleHeartbeat()
  }

  // The relay already sends WebSocket pings. Probe the encrypted end-to-end
  // path only when idle, including after a suspended computer wakes up.
  #scheduleHeartbeat() {
    this.#heartbeat = setTimeout(async () => {
      for (let attempt = 0; attempt < 2 && !this.#closed; attempt++) {
        const last = this.#metrics.last_receive_ms
        const idle = Date.now() - last
        if (idle >= 0 && idle < HEARTBEAT_MS) break
        const start = performance.now()
        try {
          await this.request('ping')
          this.#metrics.heartbeat_rtt_ms = Math.round(performance.now() - start)
          break
        } catch (error) {
          if (this.#closed || last !== this.#metrics.last_receive_ms) break
          this.#metrics.heartbeat_failures++
          if (error.code === 'busy') break
          if (attempt) return this.close(failure('connection-timeout'))
        }
      }
      if (!this.#closed) this.#scheduleHeartbeat()
    }, HEARTBEAT_MS)
    this.#heartbeat.unref?.()
  }

  upload(params, bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw failure('bad-request', 'request')
    return this.#request('attachments.put', params, bytes)
  }

  download(attachmentId, variant) {
    return this.request('attachments.get', { attachmentId, variant })
  }

  request(method, params = {}, onResult) {
    return this.#request(method, params, EMPTY, onResult)
  }

  #request(method, params, body, onResult) {
    if (this.#closed) throw this.#closed
    if (!this.#hello && method !== 'hello') throw failure('not-connected', 'request')
    if (method === 'hello' && (this.#hello || this.#pending.size)) throw failure('bad-request', 'request')
    const capability = capabilityFor(method)
    if (capability && !this.#hello.capabilities.includes(capability)) throw failure('not-supported', 'request')
    if (this.#pending.size >= MAX_PENDING) throw failure('busy', 'request')
    if (method === 'attachments.put' && !body.length) throw failure('bad-request', 'request')
    const id = ++this.#id
    let header
    try {
      header = encodePlaintextFrame({ t: 'req', id, method, params }, body, { direction: 'c2h', ...this.#limits }).header
    } catch (error) {
      if (!(error instanceof ProtocolValidationError)) throw error
      const tooLarge = error.path === '$.header' || (error.path === '$.params.size' && params.size > this.#limits.maxAttachmentBytes)
      throw failure(tooLarge ? 'too-large' : 'bad-request', 'request')
    }
    if ((method === 'sessions.prompt' || method === 'sessions.create') && params.parts) {
      checkPromptLength(params.parts, this.#hello.maxPromptChars)
      if (params.parts.some(part => part.type === 'image') && !this.#hello.capabilities.includes('attachments.image')) throw failure('not-supported', 'request')
    }
    const size = header.length + body.length
    if (this.#writing && this.#outboundBytes + size > MAX_BACKLOG) throw failure('busy', 'request')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        this.#metrics.request_timeouts++
        const error = failure('request-timeout', 'request')
        if (mutating.has(method) && !this.#outbox.has(id)) error.uncertain = true
        reject(error)
        if (this.#outbox.delete(id)) {
          this.#outboundBytes -= size
          return // Never sent, so there is no response to correlate.
        }
        // A partial frame or a lost subscription response cannot be recovered.
        if (this.#writing === id || method === 'hello' || method.endsWith('.watch') || method === 'sessions.open' || method === 'unsubscribe') return this.close(error)
        if (this.#late.size >= MAX_PENDING) this.#late.delete(this.#late.keys().next().value)
        this.#late.set(id, method)
      }, REQUEST_MS)
      this.#pending.set(id, { resolve, reject, timer, method, onResult, bytes: body.length, start: performance.now(),
        resuming: method === 'sessions.open' && params.sinceSeq !== undefined })
      this.#outbox.set(id, { header, body })
      this.#outboundBytes += size
      if (!this.#writing) void this.#flush().catch(error => this.close(error instanceof ControllerError ? error : failure('disconnected')))
    })
  }

  close(error = failure('cancelled')) {
    this.#finish(error)
    if (this.#ws.readyState === WebSocket.OPEN) this.#ws.close(error.code === 'protocol-error' ? 4400 : 1000)
    else if (this.#ws.readyState === WebSocket.CONNECTING) this.#ws.terminate()
  }

  #finish(error) {
    if (this.#closed) return
    this.#closed = error
    clearTimeout(this.#heartbeat)
    this.#signal.removeEventListener('abort', this.#abort)
    this.#waiting?.reject(error)
    this.#queue.length = 0
    this.#head = this.#bytes = 0
    this.#late.clear()
    for (const [id, waiter] of this.#pending) {
      clearTimeout(waiter.timer)
      // A peer can commit before a disconnect. Never mark other waiters or the shared close reason uncertain.
      if (mutating.has(waiter.method) && !this.#outbox.has(id)) {
        waiter.reject(Object.assign(failure(error.code, 'request'), { uncertain: true }))
      } else waiter.reject(error)
    }
    this.#outbox.clear()
    this.#outboundBytes = 0
    this.#pending.clear()
    this.#frameDecoder?.free()
    this.#transport?.free()
    this.#onEnd(error)
  }

  #opened() {
    if (this.#closed) return Promise.reject(this.#closed)
    return new Promise((resolve, reject) => {
      const open = () => { this.#ws.off('close', close); resolve() }
      const close = code => { this.#ws.off('open', open); reject(this.#closed ?? terminated(code)) }
      this.#ws.once('open', open).once('close', close)
    })
  }

  #push(data) {
    if (this.#closed) return
    if (this.#waiting) return this.#waiting.resolve(data)
    this.#bytes += byteLength(data)
    if (this.#bytes > MAX_BACKLOG || this.#queue.length - this.#head >= MAX_QUEUED_MESSAGES) return this.close(failure('protocol-error'))
    this.#queue.push(data)
  }

  #next(ms) {
    if (this.#closed) return Promise.reject(this.#closed)
    if (this.#head < this.#queue.length) {
      const data = this.#queue[this.#head]
      this.#queue[this.#head++] = undefined
      this.#bytes -= byteLength(data)
      if (this.#head === this.#queue.length) this.#head = this.#queue.length = 0
      else if (this.#head >= 64 && this.#head * 2 >= this.#queue.length) {
        this.#queue = this.#queue.slice(this.#head)
        this.#head = 0
      }
      return Promise.resolve(data)
    }
    return new Promise((resolve, reject) => {
      const timer = ms && setTimeout(() => this.#waiting?.reject(failure('connection-timeout')), ms)
      const close = callback => outcome => { clearTimeout(timer); this.#waiting = undefined; callback(outcome) }
      this.#waiting = { resolve: close(resolve), reject: close(reject) }
    })
  }

  async #control(type) {
    const raw = await this.#next(10_000)
    if (typeof raw !== 'string') throw failure('protocol-error')
    let frame
    try { frame = JSON.parse(raw) } catch { throw failure('protocol-error') }
    const error = rejected(frame)
    if (error) throw error
    if (frame?.t !== type) throw failure('protocol-error')
    return frame
  }

  async #encrypted(ms) {
    const deadline = ms === undefined ? undefined : performance.now() + ms
    let frame
    while (!frame) {
      const remaining = deadline === undefined ? undefined : deadline - performance.now()
      if (remaining !== undefined && remaining <= 0) throw failure('connection-timeout')
      const data = await this.#next(remaining)
      if (this.#closed) throw this.#closed
      if (typeof data === 'string') throw failure('protocol-error')
      try { frame = this.#frameDecoder.push(this.#transport.decrypt(data)) }
      catch { throw failure('protocol-error') }
    }
    try {
      return { value: JSON.parse(decoder.decode(frame.header)), body: frame.body }
    } catch {
      throw failure('protocol-error')
    } finally { frame.free() }
  }

  async #receive(onEvent) {
    while (!this.#closed) {
      const { value, body } = await this.#encrypted()
      const error = rejected(value)
      if (error && !body.length) throw error
      const waiting = value?.t === 'res' ? this.#pending.get(value.id) : undefined
      const method = waiting?.method ?? (value?.t === 'res' ? this.#late.get(value.id) : undefined)
      // The core enforces byte bounds before allocation. Correlate the parsed
      // header once, then apply the vendor's direction/method validation and
      // the remaining companion-v1 invariant for host-to-client bodies.
      const frame = validateFrame(value, { direction: 'h2c', responseMethod: method })
      const download = frame.t === 'res' && frame.ok && method === 'attachments.get'
      if (body.length !== (download ? frame.result.size : 0)) throw failure('protocol-error')
      if (frame.t === 'evt') {
        if (!this.#hello) throw failure('protocol-error')
        this.#metrics.last_receive_ms = Date.now()
        try {
          const result = onEvent(frame)
          if (result?.then) void Promise.resolve(result).catch(error => this.#eventError(error))
        } catch (error) { this.#eventError(error) }
        continue
      }
      if (!waiting) {
        if (!this.#late.delete(frame.id)) throw failure('protocol-error')
        continue
      }
      this.#metrics.last_receive_ms = Date.now()
      if (frame.ok && method === 'hello') this.#negotiate(frame.result)
      clearTimeout(waiting.timer)
      this.#pending.delete(frame.id)
      if (frame.ok) {
        if (download) this.#metrics.downloaded_bytes += body.length
        if (method === 'attachments.put') this.#metrics.uploaded_bytes += waiting.bytes
        if (method === 'sessions.prompt') this.#metrics.prompt_ack_ms = Math.round(performance.now() - waiting.start)
        const result = download ? { ...frame.result, body } : frame.result
        try { waiting.onResult?.(result); waiting.resolve(result) }
        catch (error) { waiting.reject(error) }
      } else {
        const code = RPC_ERRORS.has(frame.error.code) ? frame.error.code : 'remote-error'
        const failureError = failure(method === 'hello' && ['version-unsupported', 'bad-request'].includes(code) ? 'upgrade-required' : code, 'request')
        // Companion v1 wraps an oversized encoded response as bad-request. Keep other validation failures distinct.
        if (code === 'bad-request' && /^\$\.header: header exceeds \d+ bytes$/.test(frame.error.message)) {
          failureError.code = 'too-large'
          if (method === 'sessions.open') {
            // No subscription id was returned. Closing is the only way to free the peer's pending queue.
            waiting.reject(failureError)
            this.close(waiting.resuming ? failure('disconnected') : failureError)
            return
          }
        }
        if (code === 'already-resolved') failureError.byThisDevice = frame.error.details?.by === 'this-device'
        if (code === 'forbidden' && frame.error.details?.reason === 'desktop-only') failureError.code = 'desktop-only'
        waiting.reject(failureError)
      }
    }
  }

  #eventError(error) {
    this.#metrics.event_errors++
    this.#onEventError?.(error)
  }

  #sendFrame(frame) {
    for (const chunk of channelCore().encodeFrame(encoder.encode(JSON.stringify(frame)), EMPTY, PRE_HELLO, 0)) {
      this.#send(this.#transport.encrypt(chunk))
    }
  }

  // Pause large writes at a low water mark rather than buffering a whole
  // 20 MiB image in ws. Never interleave Noise fragments from other requests.
  async #flush() {
    for (const [id, { header, body }] of this.#outbox) {
      this.#writing = id
      this.#outbox.delete(id)
      this.#outboundBytes -= header.length + body.length
      const chunks = channelCore().encodeFrame(header, body, this.#limits.maxHeaderBytes, this.#limits.maxAttachmentBytes)
      for (const chunk of chunks) {
        if (this.#closed) return
        const data = this.#transport.encrypt(chunk)
        if (this.#ws.bufferedAmount < 1_048_576) this.#send(data)
        else await new Promise((resolve, reject) => this.#send(data, error => error ? reject(failure('disconnected')) : resolve()))
      }
    }
    this.#writing = undefined
  }

  #send(data, callback) {
    if (this.#closed) throw this.#closed
    if (this.#ws.readyState !== WebSocket.OPEN) throw failure('disconnected')
    if (this.#ws.bufferedAmount + byteLength(data) > MAX_BACKLOG) {
      const error = failure('protocol-error')
      this.close(error)
      throw error
    }
    this.#ws.send(data, callback)
  }
}
