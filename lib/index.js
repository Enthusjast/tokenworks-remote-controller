import { join } from 'node:path'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { PACKAGE, SERVICE, descriptors } from './contract.js'
import { Controller } from './controller.js'
import { parseConfig } from './config.js'
import { DeviceStore } from './device-store.js'
import { ControllerError, probeDeviceAccess } from './issuer.js'
import { verifiedHosts } from './discovery.js'
import { MirrorHost } from './mirror-host.js'
import { codeOf } from './problems.js'
import { secureStorage } from './login/storage.js'
import { DevicePreferences } from './preferences.js'
import { schoolIssuer, schoolSession } from './probe.js'
import { guardInbound, isGatewayOwner } from './inbound-guard.js'
import { createRemoteWorkspaces } from './remote-workspaces.js'
import { scheduler } from './runtime.js'
import manifest from '../package.json' with { type: 'json' }

export const name = 'tokenworks-remote-controller'
const initializers = []
function agent() {
  const product = process.env.TOKENWORKS_USER_AGENT_PRODUCT ?? process.env.EDUWORK_USER_AGENT_PRODUCT
  return /^[A-Za-z][A-Za-z0-9.-]{0,31}\/[0-9A-Za-z.+-]{1,40}$/.test(product ?? '') ? product : undefined
}

function present(failure) {
  if (failure instanceof RemoteError) throw failure
  const code = codeOf(failure)
  throw new RemoteError(`${name}/${code}`, code, {})
}
function ownerOnly(service) {
  if (!isGatewayOwner(service.ctx.invocation)) throw new RemoteError(`${name}/forbidden`, 'Owner desktop required', {})
}
// Keep explicit method parameter names: the legacy gateway reads them from Function#toString.
async function invoke(service, operation) {
  ownerOnly(service)
  try { return await operation() ?? {} } catch (failure) { present(failure) }
}
async function withMirror(service, connection, operation) {
  return invoke(service, async () => {
    const mirror = service.controller.requireMirror(connection)
    const value = await operation(mirror)
    if (mirror !== service.controller.requireMirror(connection)) throw new ControllerError('stale-view', 'controller')
    return value
  })
}
function current(service, scope) {
  if (service.controller.scope !== scope) throw new ControllerError('stale-view', 'controller')
}

/** Development verification only. Counters cannot survive plugin disposal. */
function countNative(service) {
  if (!service.counts) {
    const counts = service.counts = { approvals: [], questions: [], installed: true }
    for (const [key, method, calls] of [['approval', 'request', counts.approvals], ['userQuestions', 'ask', counts.questions]]) {
      const target = service.pluginCtx.get(key)
      const original = target?.[method]
      if (typeof original !== 'function') { counts.installed = false; continue }
      const previous = Object.getOwnPropertyDescriptor(target, method)
      function counted(...args) {
        if (calls.length < 256) calls.push(String(args[0]?.agent?.id ?? 'unknown'))
        return original.apply(this, args)
      }
      try {
        target[method] = counted
        service.restores.push(() => {
          if (Object.getOwnPropertyDescriptor(target, method)?.value !== counted) return
          if (previous) Object.defineProperty(target, method, previous)
          else delete target[method]
        })
      } catch { counts.installed = false }
    }
  }
  return { ...service.counts, approvals: [...service.counts.approvals], questions: [...service.counts.questions] }
}

export default class TokenworksRemoteController extends TypertRemoteService {
  constructor(ctx, input = {}) {
    super(ctx, SERVICE)
    for (const initialize of initializers) initialize.call(this)
    const { config, invalid } = parseConfig(input)
    this.invalidField = invalid
    const { dataDirectory, development, reportedPlatform: platform } = config
    this.development = development
    this.pluginCtx = ctx
    this.restores = []
    this.guarded = false
    const desktop = () => ctx.get('desktopServices')
    const store = new DeviceStore(dataDirectory, desktop)
    const preferences = new DevicePreferences(dataDirectory)
    const schedule = scheduler(config.syncConcurrency)
    const warn = code => ctx.logger?.(name)?.warn?.(JSON.stringify({ component: name, code }))
    if (platform === 'android') warn('reportedPlatform=android: 兼容模式会将这台电脑标记为 Android')
    this.account = development ? { signedIn: true, name: '本地开发签发方' } : { signedIn: false, name: '' }
    this.session = schoolSession(ctx, config, { directory: dataDirectory,
      onChange: next => {
        if (development || this.disposed) return
        this.account = { signedIn: next.signedIn, name: next.name ?? '' }
        this.loginProblem = undefined
        this.retiring = this.controller.accountChanged()
        if (next.signedIn) this.restoreConnections()
      },
      onAttempt: () => this.controller.touch(),
    })
    const root = join(dataDirectory, 'mirror')
    this.remoteWorkspaces = createRemoteWorkspaces({
      getMirrors: () => this.controller.mirrors(), root,
      registry: () => ctx.get('workspaceRegistry'), sessions: () => ctx.get('sessions'),
    })
    // Desktop agent/created listeners install scoped tools and system sections through agent.ctx.
    // Only mirror publication needs those dependencies; login and the inbound guard must outlive them.
    let agentContext
    if (config.mirrorSessions) ctx.inject(['tools', 'systemPrompt'], scope => {
      agentContext = scope
      return () => {
        agentContext = undefined
        return this.controller.isolationLost()
      }
    })
    this.controller = new Controller({
      issuer: schoolIssuer(ctx, config, { userAgent: agent(), session: this.session }), store, preferences,
      deviceName: config.deviceName, version: manifest.version, platform, maxConnections: config.maxConnections,
      unavailable: () => invalid ? new ControllerError('invalid-configuration', 'bootstrap')
        : !desktop() && !development ? new ControllerError('desktop-services-missing', 'identity') : undefined,
      localHostId: () => ctx.get('tokenworksRemote')?.remote?.identity?.hostId,
      createMirror: !config.mirrorSessions ? undefined : onChange => {
        if (!this.guarded) throw new ControllerError('isolation-unavailable', 'mirror')
        if (!agentContext) throw new ControllerError('agent-unavailable', 'mirror')
        return new MirrorHost(agentContext, {
          directory: root, schedule, historyLimit: config.historyLimit, onChange,
          onOwnership: (id, owned) => this.remoteWorkspaces.track(id, owned),
          log: warn,
        })
      },
      onMirrorProblem: warn,
    })
    ctx.on('session/created', session => this.remoteWorkspaces.vetoSession(session))
    ctx.on('agent/created', event => this.remoteWorkspaces.veto(event?.agent))
    ctx.inject(['sessionController', 'workspaceRegistry', 'workspaceController'], scope => guardInbound({
      sessionController: scope.get('sessionController'), workspaceRegistry: scope.get('workspaceRegistry'),
      workspaceController: scope.get('workspaceController'),
      isRemoteSession: id => this.remoteWorkspaces.ownsSession(id),
      isRemoteCreate: async request => Boolean(await this.remoteWorkspaces.resolve(request)),
      isRemotePath: path => this.remoteWorkspaces.ownsPath(path),
      onOpen: id => { for (const mirror of this.controller.mirrors()) mirror.onOpen(id) },
      onReady: ready => {
        this.guarded = ready
        this.controller.touch()
        if (!ready) return this.controller.isolationLost()
      },
    }))
    if (!invalid && !development) {
      ctx.inject(['desktopServices'], () => {
        void this.loadLogin().catch(() => { /* loadLogin publishes the actionable failure. */ })
        this.controller.touch()
        return () => { this.controller.accountChanged() }
      })
      if (config.loginClient === 'host') ctx.inject(['oidcAccounts'], () => {
        if (desktop()) void this.loadLogin().catch(() => {})
      })
    }
    ctx.effect(() => async () => {
      this.disposed = true
      for (const restore of this.restores) restore()
      await Promise.all([this.controller.dispose(), this.session.dispose()])
    }, `${PACKAGE}: close remote connections`)
  }

  async loadLogin() {
    if (this.invalidField || this.development) throw new ControllerError('invalid-configuration', 'bootstrap')
    try {
      this.login = await this.session.ready()
      this.account = { signedIn: this.login.snapshot.signedIn, name: this.login.snapshot.name ?? '' }
      this.loginProblem = undefined
      this.controller.touch()
      if (this.account.signedIn) this.restoreConnections()
      return this.login
    } catch (failure) {
      this.loginProblem = codeOf(failure)
      this.controller.touch()
      throw failure
    }
  }
  restoreConnections() {
    const { controller } = this
    const scope = controller.scope
    void controller.preferences.ready.then(() => {
      if (this.disposed || scope !== controller.scope || !controller.preferences.enabled) return
      return controller.refresh(scope)
    }).catch(failure => {
      if (!this.disposed && controller.scope === scope) { this.loginProblem = codeOf(failure); controller.touch() }
    })
  }
  view(after) {
    ownerOnly(this)
    const state = this.controller.view(after)
    if (!state) return null
    const approvals = [], questions = []
    for (const link of state.connections) {
      if (link.phase !== 'connected' || !link.mirror.subscriptions || ['disabled', 'paused'].includes(link.mirror.state)) continue
      const pending = this.controller.requireMirror(link.scope).pending()
      for (const entry of pending.approvals) approvals.push({ ...entry, connection: link.scope })
      for (const entry of pending.questions) questions.push({ ...entry, connection: link.scope })
    }
    return { ...state, account: this.account, approvals, questions,
      development: this.development, inactive: this.account.signedIn ? this.remoteWorkspaces.listInactive() : [], localWorkspaces: this.remoteWorkspaces.routes().local,
      ...(this.login?.attempt ? { loginAttempt: this.login.attempt } : {}),
      ...(this.loginProblem ? { loginProblem: this.loginProblem } : {}),
      ...(this.invalidField ? { invalidField: this.invalidField } : {}),
    }
  }
  signIn() {
    return invoke(this, async () => {
      const started = await (await this.loadLogin()).begin()
      return { manual: started.manual === true }
    })
  }
  complete(scope, callbackLink) {
    return invoke(this, async () => {
      this.controller.assertScope(scope)
      const login = await this.loadLogin()
      current(this, scope)
      await login.complete(callbackLink)
    })
  }
  cancelLogin(scope) { return invoke(this, async () => { current(this, scope); await this.login?.cancel() }) }
  reopenLogin(scope) { return invoke(this, async () => { current(this, scope); await this.login.reopen() }) }
  signOut(scope) {
    return invoke(this, async () => {
      current(this, scope)
      try {
        const login = await this.session.ready()
        current(this, scope)
        const result = await login.signOut()
        this.revocation = result?.revocation
      } catch (failure) { this.loginProblem = codeOf(failure); throw failure }
      finally { await this.retiring; this.controller.touch() }
    })
  }
  resetLogin(scope) {
    return invoke(this, async () => {
      current(this, scope)
      if (this.invalidField || this.development) throw new ControllerError('invalid-configuration', 'bootstrap')
      await this.session.reset()
      this.login = this.loginProblem = undefined
      this.account = { signedIn: false, name: '' }
      await this.controller.accountChanged()
    })
  }
  refresh(scope) { return invoke(this, () => this.controller.refresh(scope)) }
  connect(scope, hostId) { return invoke(this, () => this.controller.connect(scope, hostId)) }
  disconnect(scope, hostId) { return invoke(this, () => this.controller.disconnect(scope, hostId)) }
  automatic(scope, hostId, enabled) { return invoke(this, () => this.controller.automatic(scope, hostId, enabled)) }
  forget(scope, hostId) { return invoke(this, () => this.controller.forget(scope, hostId)) }
  resync(connection) { return invoke(this, () => this.controller.resync(connection)) }
  models(connection) { return withMirror(this, connection, mirror => mirror.models()) }
  selectModel(connection, sessionId, modelId) { return withMirror(this, connection, mirror => mirror.selectModel(sessionId, modelId)) }
  cleanWorkspace(scope, workspaceId) {
    return invoke(this, async () => {
      this.controller.assertScope(scope)
      await this.remoteWorkspaces.clean(workspaceId)
      this.controller.touch()
    })
  }
  startSession(request) { return invoke(this, () => this.remoteWorkspaces.start(request)) }
  openSession(connection, sessionId) { return withMirror(this, connection, mirror => mirror.openSession(sessionId)) }
  search(connection, query) { return withMirror(this, connection, mirror => mirror.search(query)) }
  history(connection, sessionId, beforeSeq) { return withMirror(this, connection, mirror => mirror.page(sessionId, beforeSeq ?? undefined)) }
  image(connection, sessionId, attachmentId, variant) { return withMirror(this, connection, mirror => mirror.image(sessionId, attachmentId, variant)) }
  retry(connection, sessionId, requestId) { return withMirror(this, connection, mirror => mirror.retry(sessionId, requestId)) }
  decide(connection, id, decision) { return withMirror(this, connection, mirror => mirror.decide(id, decision)) }
  answer(connection, id, answers) { return withMirror(this, connection, mirror => mirror.answer(id, answers)) }
  diagnostics(scope) {
    return invoke(this, async () => {
      current(this, scope)
      const controller = this.controller
      const storage = await secureStorage(this.pluginCtx.get('desktopServices')).then(() => 'available', failure => codeOf(failure))
      current(this, scope)
      const report = this.invalidField ? { ok: false, steps: [{ stage: 'bootstrap', code: 'invalid-configuration' }] }
        : await probeDeviceAccess(controller.issuer, { signal: controller.signal, verifyHosts: (...args) => verifiedHosts(controller.issuer, ...args) })
      current(this, scope)
      const state = controller.view(-1)
      const links = state.connections.map(({ phase, problem, mirror, metrics }) => ({ phase, mirror: mirror.state, subscriptions: mirror.subscriptions,
        ...(problem && { problem: problem.code }), ...(mirror.failures && { failures: mirror.failures }),
        metrics: { discovery_duration_ms: state.discoveryMs, active_mirrors: mirror.loaded, ...metrics } }))
      return { version: manifest.version, platform: controller.platform, storage, guard: this.guarded, preferences: !controller.preferences.failed,
        ...report, links, ...(this.revocation ? { revocation: this.revocation } : {}) }
    })
  }
  async inboundProbe(request) {
    ownerOnly(this)
    if (!this.development) throw new RemoteError(`${name}/development-only`, 'development only', {})
    const controller = this.pluginCtx.get('sessionController')
    const registry = this.pluginCtx.get('workspaceRegistry')
    const signal = new AbortController().signal
    const attempt = async call => { try { await call(); return 'allowed' } catch (error) { return error?.code ?? 'internal' } }
    if (!this.remoteWorkspaces.ownsSession(request.sessionId) || !await this.remoteWorkspaces.resolve(request)) throw new RemoteError(`${name}/invalid-probe`, 'Mirror required', {})
    return {
      list: (await controller.list({}, signal)).items.map(item => item.sessionId),
      workspaces: (registry?.list?.() ?? []).map(workspace => String(workspace.id ?? workspace.workspaceId)),
      events: await attempt(() => controller.events({ address: { kind: 'session', sessionId: request.sessionId } }, signal)),
      cancel: await attempt(() => controller.cancel({ sessionId: request.sessionId }, signal)),
      create: await attempt(() => controller.create({ workspaceId: request.workspaceId }, signal)),
      ...(request.countNative === true ? { native: countNative(this) } : {}),
    }
  }
}

for (const { method } of descriptors) {
  Remote(method)(TokenworksRemoteController.prototype[method], {
    kind: 'method', name: method, static: false, private: false,
    addInitializer(initializer) { initializers.push(initializer) },
  })
}
