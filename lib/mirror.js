import { agentEvents } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deliveryError, MirrorInbox } from './mirror-delivery.js'
import { MirrorProjector } from './mirror-projector.js'

/** DSH 的同步入口；网络投递、远端回合、取消确认和维护共享一个停稳边界。 */
export class MirrorAgent {
  id
  session
  remoteMirror = true
  ctx
  scope
  inbox
  status = 'idle'
  options = {}
  model = {
    current: () => this.options.model ? { provider: this.options.provider, model: this.options.model } : undefined,
    select: () => {
      this.warn('remote-model-readonly')
      throw deliveryError('remote-model-readonly')
    },
  }
  #events
  #source
  #projector
  #activity
  #maintenance
  #wake = false
  #scheduled = false
  #driving = new Set()
  #stop
  #cancelRequests = 0
  #warning
  #paused = false
  #disposed = false

  constructor({ id, session, ctx, source, streamDelay = 24 }) {
    this.id = id
    this.session = session
    this.scope = createScope(ctx, this)
    this.ctx = this.scope.ctx
    this.#source = source
    this.inbox = new MirrorInbox(this)
    this.#events = agentEvents(ctx, this)
    this.#projector = new MirrorProjector(this, streamDelay, () => this.#syncActivity())
  }

  get metrics() { return this.#projector.metrics }
  get issues() {
    const issues = this.inbox.issues
    if (this.#stop) issues.push({ code: 'cancel-pending' })
    if (this.#warning) issues.push({ code: this.#warning })
    return issues
  }

  notify(event, payload) { this.#events.emit(event, payload) }
  changed() { if (!this.#disposed) this.#source.changed?.() }
  warn(code) {
    if (this.#warning === code) return
    this.#warning = code
    this.changed()
  }

  setModel(model) {
    if (model?.id === this.options.model) return
    this.options = model?.id ? { provider: 'tokenworks-remote', model: model.id } : {}
  }

  setPaused(paused) {
    if (this.#disposed || this.#paused === paused) return
    this.#paused = paused
    if (paused) this.#projector.pause()
    this.#schedule()
  }

  send(message, target, wakeup) {
    if (this.#disposed || this.#paused) throw deliveryError('not-connected')
    this.inbox.append(target, message)
    if (wakeup) {
      this.#wake = true
      this.#schedule()
    }
  }

  followup(message) { this.send(message, 'next-turn', true) }
  steer(message) { this.send(message, 'next-step', true) }
  inject(message) { this.send(message, 'next-step', false) }

  retry(requestId) {
    if (this.#disposed || this.#paused) throw deliveryError('not-connected')
    this.inbox.retry(requestId)
    this.#wake = true
    this.#schedule()
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    if (this.#disposed) return
    try {
      if (!options.keepInbox) {
        this.#wake = false
        this.inbox.clear()
      }
    } finally {
      this.#maintenance?.abort(cause)
      if (cause.kind !== 'disposed' && !this.#stop && (this.#projector.active || this.inbox.submitted)) {
        this.#projector.flush()
        const stop = this.#stop = { cause, turn: this.#projector.turn, accepted: false }
        this.#warning = undefined
        this.#syncActivity()
        this.changed()
        void this.#requestStop(stop)
      }
    }
  }

  async #requestStop(stop) {
    this.#cancelRequests++
    try {
      if (this.#paused) throw deliveryError('not-connected')
      await this.#source.cancel()
      // accepted 只是受理，只有远端回合结束或状态切换到 idle 才真正停稳。
      stop.accepted = true
    } catch {
      if (this.#stop !== stop) return
      this.#stop = undefined
      this.warn('cancel-unconfirmed')
    } finally {
      this.#cancelRequests--
      this.#schedule()
    }
  }

  async whenIdle() {
    while (this.#activity) await this.#activity.promise
  }

  runMaintenance(task) {
    if (this.#disposed || this.#paused) throw deliveryError('not-connected')
    if (this.#activity) throw new Error(`agent "${this.id}" already has active work`)
    const controller = this.#maintenance = new AbortController()
    this.#syncActivity()
    return (async () => {
      try {
        return await task(controller.signal)
      } finally {
        this.#maintenance = undefined
        if (controller.signal.reason?.kind === 'disposed') this.#wake = false
        this.#schedule()
      }
    })()
  }

  #canSend() { return !this.#disposed && !this.#paused && !this.#maintenance && !this.#stop }

  #schedule() {
    if (this.#wake && this.#canSend() && !this.#scheduled) {
      this.#scheduled = true
      queueMicrotask(() => {
        if (this.#canSend() && this.#wake) {
          this.#wake = false
          if (this.inbox.nextStep.length && !this.#driving.has('next-step')) void this.#drain('next-step')
          if (this.inbox.nextTurn.length && !this.#driving.has('next-turn')) void this.#drain('next-turn')
        }
        this.#scheduled = false
        this.#schedule()
      })
    }
    this.#syncActivity()
  }

  async #drain(target) {
    this.#driving.add(target)
    try {
      while (this.#canSend()) {
        const entry = this.inbox.next(target)
        if (!entry) return
        await this.inbox.deliver(entry, this.#source)
      }
      this.#wake ||= this.inbox.hasPending
    } catch (error) {
      // RPC 结果由 inbox 处理；此处是 Session 拒绝持久化等驱动器故障。
      this.notify('agent/error', { turn: this.#projector.turn, step: 0, error })
    } finally {
      this.#driving.delete(target)
      this.#syncActivity()
    }
  }

  #syncActivity() {
    const running = !this.#disposed && (this.#projector.active || this.#driving.size || this.#scheduled || this.#stop)
    if (running || this.#maintenance || (!this.#disposed && this.#cancelRequests)) this.#activity ??= Promise.withResolvers()
    else {
      this.#activity?.resolve()
      this.#activity = undefined
    }
    const status = running ? 'running' : 'idle'
    if (status === this.status) return
    this.status = status
    this.notify('agent/status', { status })
  }

  beginHistory(turnId) {
    if (this.#disposed) return
    this.#projector.begin(turnId)
  }

  endHistory() { this.setRunning(false) }

  setRunning(running) {
    if (this.#disposed) return
    if (running) this.#projector.begin()
    else {
      this.#projector.end(this.#stop?.accepted ? { kind: 'aborted', reason: this.#stop.cause } : undefined)
      this.#finishStop()
    }
    this.#syncActivity()
  }

  #finishStop() {
    if (!this.#stop && this.#warning !== 'cancel-unconfirmed') return
    this.#stop = undefined
    if (this.#warning === 'cancel-unconfirmed') this.#warning = undefined
    this.changed()
    this.#schedule()
  }

  applyItem(item) {
    if (this.#disposed || !item) return
    this.#projector.applyItem(item)
    if (this.#stop && this.#stop.turn && this.#stop.turn !== this.#projector.turn) this.#finishStop()
    if (this.#warning === 'prompt-delivered' && !this.inbox.submitted) this.warn(undefined)
  }

  applyDelta(delta) { if (!this.#disposed && delta) this.#projector.applyDelta(delta) }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#maintenance?.abort({ kind: 'disposed' })
    this.#stop = undefined
    this.inbox.dispose()
    this.#projector.dispose()
    this.#syncActivity()
  }
}

/** DSH 0.3 使用内存 SessionData；旧版的 prepare 直接接收 id。 */
async function prepareMirrorSession(ctx, sessions, { id, cwd, createdAt }) {
  const sessionData = ctx.get('sessionData')
  if (!sessionData) return sessions.prepare(id, { meta: { cwd, createdAt } })
  const [{ ArraySessionData }, { buildSessionHeader, checkSessionLog }] = await Promise.all([
    import('@deepseek-ai/dsh-session-data'),
    import('@deepseek-ai/dsh-session'),
  ])
  const log = checkSessionLog(id, buildSessionHeader(id, { cwd, createdAt }), undefined, undefined, 'snapshot')
  return sessions.prepare(new ArraySessionData(log, sessionData), { mode: 'create' })
}

/** 发布失败和正常卸载走同一清理路径，始终先隔离 Agent，再注销、移出 Session 并释放作用域。 */
export async function publishMirror(ctx, { id, cwd, createdAt = Date.now(), createSource, onOwnership, streamDelay }) {
  const sessions = ctx.get('sessions')
  const agents = ctx.get('agents')
  if (!sessions || !agents) throw new Error('mirror requires the sessions and agents services')
  const session = await prepareMirrorSession(ctx, sessions, { id, cwd, createdAt })
  const detach = sessions.enter(session)
  let agent
  let source
  let registered
  let disposing
  async function cleanup(errors) {
    try { agent?.dispose() } catch (error) { errors.push(error) }
    try {
      if (typeof registered === 'function') await registered()
      else await registered?.dispose?.()
    } catch (error) { errors.push(error) }
    try { await detach() } catch (error) { errors.push(error) }
    try { onOwnership?.(id, false) } catch (error) { errors.push(error) }
    try { await agent?.scope.dispose() } catch (error) { errors.push(error) }
    if (errors.length > 1) throw new AggregateError(errors, 'mirror cleanup failed', { cause: errors[0] })
    if (errors.length) throw errors[0]
  }
  try {
    onOwnership?.(id, true)
    sessions.announce(session)
    agent = new MirrorAgent({
      id, session, ctx, streamDelay,
      source: {
        prompt: request => source.prompt(request), cancel: () => source.cancel(), changed: () => source.changed?.(),
      },
    })
    source = createSource(agent)
    registered = await agents.register(agent)
  } catch (error) {
    await cleanup([error])
  }
  return { agent, session, dispose() { return disposing ??= cleanup([]) } }
}
