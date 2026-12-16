import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { DeviceChannel } from './device-channel.js'
import { identityScope, newIdentity } from './device-store.js'
import { discover } from './discovery.js'
import { ControllerError } from './issuer.js'
import { codeOf, loginRequired, publicProblem, retryable } from './problems.js'
import { ConnectionRuntime } from './runtime.js'
import { waitFor } from './login/http.js'
import { backoff } from './util.js'

const error = (code, stage = 'controller') => new ControllerError(code, stage)
const normalize = failure => failure instanceof ControllerError ? failure : error(codeOf(failure))
const DISCOVERY_TTL = 5_000
const emptyMirror = state => ({ state, total: 0, loaded: 0, subscriptions: 0, capabilities: [], sessions: [] })

/** Account discovery is shared; tickets, channels, subscriptions and action scopes never are. */
export class Controller {
  #account = new AbortController()
  #scope = randomUUID()
  #revision = 0
  #targets = new Map()
  #revoked = new Set()
  #links = new Map()
  #retiring = new Map()
  #discovery
  #discovering
  #refreshing
  #problem
  #disposed = false
  #discoveredAt = 0
  #duration = 0
  #restored = false

  constructor({ issuer, store, deviceName = hostname(), version, dial, retryDelay = backoff, unavailable, localHostId,
    platform = 'desktop', createMirror, onMirrorProblem, preferences, maxConnections = 4, discoverHosts = discover }) {
    this.issuer = issuer
    this.store = store
    this.deviceName = [...deviceName.trim() || 'TokenWorks Desktop'].slice(0, 64).join('')
    this.version = version
    this.dial = dial ?? ((url, signal, onEnd, onEventError) => new DeviceChannel(url, signal, onEnd, onEventError))
    this.retryDelay = retryDelay
    this.unavailable = unavailable
    this.localHostId = localHostId
    this.platform = platform
    this.createMirror = createMirror
    this.onMirrorProblem = onMirrorProblem
    this.preferences = preferences
    this.maxConnections = maxConnections
    this.discoverHosts = discoverHosts
  }

  touch = () => { this.#revision++ }
  assertScope(scope) {
    if (this.#disposed || scope !== this.#scope) throw error('stale-view')
    const unavailable = this.unavailable?.()
    if (unavailable) throw unavailable
    if (!this.issuer) throw error('invalid-configuration', 'bootstrap')
  }
  get scope() { return this.#scope }
  get signal() { return this.#account.signal }
  *mirrors() {
    for (const link of this.#links.values()) if (link.mirror && !link.mirror.stopped) yield link.mirror
  }
  #lookup(connection) {
    for (const link of this.#links.values()) if (link.scope === connection) return link
    throw error('stale-view')
  }
  requireMirror(connection) {
    const link = this.#lookup(connection)
    if (link.phase !== 'connected' || !link.mirror || link.mirror.stopped) throw error('not-connected')
    return link.mirror
  }

  #describe(link) {
    const mirror = link.mirror?.status?.() ?? emptyMirror(!this.createMirror ? 'disabled' : link.mirrorProblem ? 'failed' : 'syncing')
    if (link.mirrorProblem) {
      mirror.problem = link.mirrorProblem
      if (link.syncFailure) mirror.failures = [link.syncFailure]
      if (mirror.state === 'ready') mirror.state = 'partial'
    }
    return {
      scope: link.scope, hostId: link.id, hostName: link.name, phase: link.phase, mirror,
      ...(link.problem ? { problem: publicProblem(link.problem) } : {}),
      ...(link.code ? { pairingCode: link.code, pairingExpiresAt: link.pairingExpiresAt } : {}),
      ...(link.connectedAt ? { connectedAt: link.connectedAt } : {}),
      workspaces: link.mirror?.workspaces?.map(({ id }) => id) ?? [],
      metrics: { ...link.metrics, ...link.channel?.metrics, ...mirror.metrics },
    }
  }

  view(after) {
    if (after === this.#revision) return null
    const connections = Array.from(this.#links.values(), link => this.#describe(link))
    const current = connections.at(-1)
    const unavailable = this.unavailable?.() ?? (!this.issuer ? error('invalid-configuration', 'bootstrap') : undefined)
    const problem = this.#problem ?? unavailable
    const hosts = Array.from(this.#targets.values(), ({ id, name, online, lastSeenAt }) => {
      const key = this.#namespace(id)
      const pref = this.preferences?.get(key)
      const link = this.#links.get(id)
      return { id, name, online, lastSeenAt, automatic: pref?.automatic === true,
        trust: this.#revoked.has(key) || pref?.revoked ? 'revoked' : link?.paired || pref?.lastConnected ? 'trusted' : 'unknown',
        ...(pref?.lastConnected ? { lastConnected: pref.lastConnected } : {}) }
    })
    return {
      scope: this.#scope, revision: this.#revision, phase: current?.phase ?? (this.#refreshing ? 'discovering' : 'idle'),
      reportedPlatform: this.platform, deviceName: this.deviceName, hosts, connections,
      discoveryMs: this.#duration, refreshing: Boolean(this.#refreshing), maxConnections: this.maxConnections,
      ...(problem ? { problem: publicProblem(problem) } : current?.problem ? { problem: current.problem } : {}),
      ...(current ? { hostId: current.hostId, hostName: current.hostName, ...(current.pairingCode ? { pairingCode: current.pairingCode } : {}) } : {}),
    }
  }

  accountChanged(failure) {
    this.#account.abort(error('stale-view'))
    for (const link of this.#links.values()) this.#stop(link)
    this.#account = new AbortController()
    this.#scope = randomUUID()
    this.#targets.clear()
    this.#discovery = this.#discovering = this.#refreshing = undefined
    this.#restored = false
    this.#duration = 0
    this.#problem = failure && normalize(failure)
    this.touch()
    return Promise.all([...this.#retiring.values()])
  }
  async dispose() {
    this.#disposed = true
    await this.accountChanged()
    await this.preferences?.drain()
  }
  #namespace(id) { return identityScope(this.#discovery.config, this.#discovery.account, id) }

  #snapshot(signal, fresh = false) {
    signal.throwIfAborted()
    if (!fresh && this.#discovery && !this.#discovering && performance.now() - this.#discoveredAt < DISCOVERY_TTL) return Promise.resolve(this.#discovery)
    if (!this.#discovering) {
      const owner = this.signal
      const started = performance.now()
      this.#discovering = (async () => {
        const snapshot = await this.discoverHosts(this.issuer, owner)
        await this.preferences?.ready
        owner.throwIfAborted()
        const previous = this.#discovery
        if (previous && (previous.account !== snapshot.account || previous.config.relayUrl !== snapshot.config.relayUrl || previous.config.issuer !== snapshot.config.issuer)) {
          this.accountChanged(error('stale-view'))
          throw error('stale-view')
        }
        this.#discovery = snapshot
        this.#discoveredAt = performance.now()
        this.#duration = Math.round(this.#discoveredAt - started)
        const self = this.localHostId?.()
        this.#targets = new Map(snapshot.hosts.filter(host => host.id !== self).map(host => [host.id, host]))
        this.touch()
        return snapshot
      })().finally(() => { if (!owner.aborted) this.#discovering = undefined })
    }
    return waitFor(this.#discovering, signal)
  }

  async refresh(scope) {
    this.assertScope(scope)
    if (this.#refreshing) return this.#refreshing
    const signal = this.signal
    this.#problem = undefined
    this.#refreshing = (async () => {
      try {
        await this.#snapshot(signal, true)
        signal.throwIfAborted()
        for (const link of this.#links.values()) {
          if (link.phase === 'offline' && this.#targets.get(link.id)?.online) link.wake?.abort()
        }
        if (!this.#restored) {
          this.#restored = true
          for (const target of this.#targets.values()) {
            if (this.#links.size >= this.maxConnections) break
            if (this.preferences?.get(this.#namespace(target.id))?.automatic && !this.#links.has(target.id)) this.#connect(target, false)
          }
        }
      } catch (failure) {
        signal.throwIfAborted()
        if (loginRequired(failure)) this.accountChanged(failure)
        else this.#problem = normalize(failure)
      } finally {
        if (!signal.aborted) this.#refreshing = undefined
        this.touch()
      }
    })()
    this.touch()
    return this.#refreshing
  }

  connect(scope, id) {
    this.assertScope(scope)
    const host = this.#targets.get(id)
    if (!host) throw error('host-unavailable')
    this.#connect(host, true)
  }
  #connect(target, allowEnroll) {
    const previous = this.#links.get(target.id)
    if (previous?.phase === 'revoked') throw error('revoked')
    if (previous?.running) { previous.wake?.abort(); return }
    if (!previous && this.#links.size >= this.maxConnections) throw error('connection-limit')
    const link = new ConnectionRuntime(target, this.#namespace(target.id))
    this.#links.set(link.id, link)
    this.#problem = undefined
    link.running = this.#run(link, allowEnroll).catch(failure => {
      if (!link.life.signal.aborted) {
        link.phase = 'failed'
        link.problem = normalize(failure)
      }
    }).finally(() => { link.running = undefined; this.touch() })
    this.touch()
  }
  #stop(link) {
    this.#links.delete(link.id)
    const cleanup = link.stop(error('stale-view')).finally(() => {
      if (this.#retiring.get(link.id) === cleanup) this.#retiring.delete(link.id)
    })
    this.#retiring.set(link.id, cleanup)
    return cleanup
  }
  async disconnect(scope, hostId) {
    this.assertScope(scope)
    const selected = hostId ? [this.#links.get(hostId)].filter(Boolean) : [...this.#links.values()]
    const cleanup = selected.map(link => this.#stop(link))
    this.touch()
    await Promise.all([...cleanup, ...selected.filter(link => this.preferences?.get(link.namespace)?.automatic)
      .map(link => this.preferences.update(link.namespace, { automatic: false }))])
    this.touch()
  }
  async automatic(scope, hostId, enabled) {
    this.assertScope(scope)
    if (!this.#targets.has(hostId)) throw error('host-unavailable')
    const link = this.#links.get(hostId)
    if (enabled && (!link?.paired || link.phase !== 'connected')) throw error('not-connected')
    await this.preferences.update(this.#namespace(hostId), { automatic: enabled })
    this.touch()
  }
  async forget(scope, hostId) {
    this.assertScope(scope)
    if (!this.#targets.has(hostId)) throw error('host-unavailable')
    if (this.#links.has(hostId) || this.#retiring.has(hostId)) throw error('busy')
    const key = this.#namespace(hostId)
    const cleanup = (async () => {
      await this.preferences.update(key, null)
      this.assertScope(scope)
      await this.store.forget(key)
      this.#revoked.delete(key)
    })().finally(() => { if (this.#retiring.get(hostId) === cleanup) this.#retiring.delete(hostId); this.touch() })
    this.#retiring.set(hostId, cleanup)
    await cleanup
  }
  async isolationLost() {
    const stopping = [...this.#retiring.values()]
    for (const link of this.#links.values()) {
      if (!link.mirror) continue
      link.scope = randomUUID()
      this.#mirrorFailure(link, error('isolation-unavailable', 'mirror'))
      stopping.push(this.#clearMirror(link))
    }
    await Promise.all(stopping)
  }
  async resync(connection) {
    const link = this.#lookup(connection)
    if (!link.channel || link.phase !== 'connected' || !this.createMirror) throw error('not-connected')
    if (link.syncing || link.clearing) throw error('busy')
    if (link.mirror && !link.mirror.stopped) {
      await link.mirror.retrySync()
      link.mirrorProblem = link.syncFailure = undefined
      this.touch()
      return
    }
    await this.#startMirror(link)
  }
  async #startMirror(link) {
    if (!this.createMirror) return
    link.syncing = true
    link.mirrorProblem = link.syncFailure = undefined
    const channel = link.channel
    const scope = link.scope
    const started = performance.now()
    try {
      if (link.clearing) await link.clearing
      if (link.scope !== scope || link.channel !== channel || link.life.signal.aborted) return
      const context = { channel, hello: link.hello, host: { id: link.id, name: link.name, namespace: link.namespace } }
      if (link.mirror && !link.mirror.stopped) await link.mirror.resume(context)
      else {
        link.mirror = this.createMirror(this.touch, { hostId: link.id, namespace: link.namespace })
        await link.mirror.start(context)
      }
      if (link.scope !== scope || link.channel !== channel || link.life.signal.aborted) return
      link.metrics.mirror_first_ready_ms = Math.round(performance.now() - started)
      const mirror = link.mirror
      void Promise.resolve(mirror.ready?.()).then(() => {
        if (link.channel !== channel || link.mirror !== mirror) return
        link.metrics.mirror_all_ready_ms = Math.round(performance.now() - started)
        this.touch()
      }).catch(failure => { if (link.scope === scope) this.#mirrorFailure(link, failure) })
    } catch (failure) {
      if (link.scope !== scope) return
      await this.#clearMirror(link)
      this.#mirrorFailure(link, failure)
    } finally { link.syncing = false; this.touch() }
  }
  #mirrorFailure(link, failure) {
    link.mirrorProblem = codeOf(failure, 'mirror-failed')
    link.syncFailure = failure.syncFailure
    this.onMirrorProblem?.(link.mirrorProblem)
    this.touch()
  }
  #clearMirror(link) {
    if (link.clearing || !link.mirror) return link.clearing
    const mirror = link.mirror
    link.mirror = undefined
    link.clearing = (async () => {
      try { await mirror.stop() } catch (failure) { this.#mirrorFailure(link, failure) }
    })().finally(() => { link.clearing = undefined })
    return link.clearing
  }

  async #run(link, allowEnroll) {
    const signal = link.life.signal
    await this.#retiring.get(link.id)
    let attempt = 0, ticketFailures = 0, credentialRetry = false
    try {
      while (!signal.aborted) {
        let channel, record, close
        try {
          const { config, account } = await this.#snapshot(signal, attempt > 0 || credentialRetry || ticketFailures > 0)
          signal.throwIfAborted()
          const host = this.#targets.get(link.id)
          if (!host || this.#namespace(link.id) !== link.namespace) throw error('host-unavailable')
          link.name = host.name
          if (this.#revoked.has(link.namespace) || this.preferences?.get(link.namespace)?.revoked) throw error('revoked')
          record = await this.store.read(link.namespace, signal)
          signal.throwIfAborted()
          if (record?.status === 'revoked') throw error('revoked')
          link.paired = record?.status === 'trusted'
          if (!allowEnroll && !link.paired) throw error('identity-unavailable')
          if (!host.online) throw error('host-offline')
          if (!record) {
            record = { status: 'pending', identity: newIdentity() }
            await this.store.write(link.namespace, record.status, record.identity, signal)
          }
          const device = record.identity
          const enroll = record.status === 'pending' && !host.registered.has(device.deviceId)
          const grant = await this.issuer.ticket({ hostId: link.id, deviceId: device.deviceId }, signal)
          signal.throwIfAborted()
          if (grant.account !== account) { this.accountChanged(error('stale-view')); return }
          const end = Promise.withResolvers()
          channel = this.dial(config.relayUrl, signal, end.resolve, failure => this.#mirrorFailure(link, failure))
          link.channel = channel
          const started = performance.now()
          await channel.handshake({ config, host, device, ticket: grant.ticket, enroll, name: this.deviceName, version: this.version,
            platform: this.platform, onPairing: code => {
              link.phase = 'pairing'; link.code = code; link.pairingExpiresAt = Date.now() + 120_000; this.touch()
            },
          })
          signal.throwIfAborted()
          link.metrics.handshake_duration_ms = Math.round(performance.now() - started)
          if (!link.paired) await this.store.write(link.namespace, 'trusted', device, signal)
          link.paired = true
          allowEnroll = false
          link.code = undefined
          channel.start(frame => {
            if (link.channel === channel && !signal.aborted) link.mirror?.accept(frame, channel)
          })
          link.hello = await channel.hello(this.deviceName, this.version, this.platform)
          signal.throwIfAborted()
          link.connectedAt = Date.now()
          link.phase = 'connected'
          link.problem = undefined
          link.scope = randomUUID()
          this.touch()
          void this.preferences?.update(link.namespace, { lastConnected: link.connectedAt }).then(this.touch, this.touch)
          await this.#startMirror(link)
          attempt = ticketFailures = 0
          credentialRetry = false
          close = await end.promise
        } catch (failure) { close = normalize(failure) }
        finally {
          link.channel = undefined
          link.code = undefined
          channel?.close(close)
        }
        if (signal.aborted) return
        if (close.code === 'revoked' || link.paired && close.code === 'unknown-device') {
          this.#revoked.add(link.namespace)
          link.phase = 'revoked'
          link.problem = error('revoked')
          await this.#clearMirror(link)
          this.touch()
          if (record?.status !== 'revoked') {
            try { await this.store.write(link.namespace, 'revoked') }
            catch { link.problem = error('revocation-save-failed', 'identity') }
          }
          if (this.preferences) await this.preferences.update(link.namespace, { automatic: false, revoked: true }).catch(() => this.touch())
          return
        }
        if (loginRequired(close)) { this.accountChanged(close); return }
        const refreshKey = !credentialRetry && close.code === 'handshake-failed'
        const refreshTicket = ['bad-ticket', 'ticket-rejected'].includes(close.code) && ++ticketFailures < 3
        if (refreshKey) credentialRetry = true
        link.problem = close
        const offline = close.code === 'host-offline'
        const recover = refreshKey || refreshTicket || link.paired && retryable(close)
        link.phase = offline ? 'offline' : recover ? 'reconnecting' : 'failed'
        if (!recover) return
        link.metrics.reconnect_attempts++
        link.scope = randomUUID()
        await link.mirror?.pause?.()
        this.touch()
        const wake = link.wake = new AbortController()
        const delay = refreshKey || refreshTicket ? 0 : Math.min(2_147_483_647, Math.max(close.retryAfterMs ?? 0, this.retryDelay(attempt++), offline ? 15_000 : 0))
        try { await sleep(delay, undefined, { signal: AbortSignal.any([signal, wake.signal]), ref: false }) }
        catch (failure) { if (!signal.aborted && !wake.signal.aborted) throw failure }
        finally { link.wake = undefined }
      }
    } finally { await this.#clearMirror(link) }
  }
}
