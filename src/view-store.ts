import type { Remote, View, Result } from './remote'

export class RemoteFailure extends Error {
  readonly code: string
  constructor(code: string, message?: string) {
    super(message ?? code)
    this.code = code
  }
}
export async function unwrap<T>(request: Promise<Result<T>>): Promise<T> {
  const result = await request
  if (result.ok) return result.value
  const code = (result.error.code ?? 'internal').replace(/^tokenworks-remote-controller\//, '')
  throw new RemoteFailure(code, result.error.message)
}

export function pendingCount(view: View) {
  return view.approvals.length + view.questions.reduce((count, item) => count + Number(!item.late), 0)
}

type Snapshot = { view: View | null; failure?: string }

/** A single reader per remote service. Late answers cannot replace a newer account's view. */
export class ViewStore {
  readonly remote: Remote
  private snapshot: Snapshot = { view: null }
  private listeners = new Set<() => void>()
  private local = new Set<string>()
  private connections = new Map<string, AbortController>()
  private workspaces = new Map<string, AbortSignal>()
  private timer?: number
  private disposed = false
  private running = false
  private again = false
  private errors = 0
  private detectedAccount?: string
  private inSettings = 0

  constructor(remote: Remote) {
    this.remote = remote
    document.addEventListener('visibilitychange', this.refresh)
    window.addEventListener('focus', this.refresh)
    window.addEventListener('online', this.refresh)
    this.refresh()
  }
  getSnapshot = () => this.snapshot
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  enter = () => {
    this.inSettings++
    this.refresh()
    return () => { this.inSettings-- }
  }
  isLocal = (workspaceId: string) => !this.snapshot.failure && this.local.has(workspaceId)
  connectionSignal = (workspaceId: string) => this.workspaces.get(workspaceId)
  signalFor = (scope: string) => this.connections.get(scope)?.signal

  private update(next: Snapshot) {
    this.snapshot = next
    if (!next.view) {
      for (const life of this.connections.values()) life.abort()
      this.connections.clear()
      this.workspaces.clear()
      this.local.clear()
      this.detectedAccount = undefined
    } else if (!next.failure) {
      const { connections, localWorkspaces } = next.view
      this.local = new Set(localWorkspaces)
      this.workspaces.clear()
      const previous = this.connections
      this.connections = new Map()
      for (const link of connections) {
        if (link.phase !== 'connected' || ['disabled', 'failed', 'paused'].includes(link.mirror.state)) continue
        const life = previous.get(link.scope) ?? new AbortController()
        previous.delete(link.scope)
        this.connections.set(link.scope, life)
        for (const id of link.workspaces) this.workspaces.set(id, life.signal)
      }
      for (const life of previous.values()) life.abort()
    }
    for (const notify of this.listeners) notify()
  }
  refresh = () => {
    if (this.disposed) return
    window.clearTimeout(this.timer)
    if (this.running) { this.again = true; return }
    void this.poll()
  }
  private async poll() {
    this.running = true
    try {
      const next = await unwrap(this.remote.view(this.errors ? -1 : this.snapshot.view?.revision ?? -1))
      if (this.disposed) return
      if (next) this.update({ view: next })
      this.errors = 0
      const v = this.snapshot.view
      if (this.inSettings && v?.account.signedIn && !v.refreshing && !v.problem && v.scope !== this.detectedAccount) {
        this.detectedAccount = v.scope
        if (!v.hosts.length && !v.connections.length) void unwrap(this.remote.refresh(v.scope)).then(this.refresh, this.refresh)
      }
    } catch (error) {
      if (this.disposed) return
      this.errors++
      const failure = error instanceof RemoteFailure ? error.code : 'network'
      const invalid = ['forbidden', 'gateway/forbidden', 'stale-view', 'login-expired', 'login-required'].includes(failure)
      if (this.snapshot.failure !== failure) this.update({ view: invalid ? null : this.snapshot.view, failure })
    } finally {
      this.running = false
      if (!this.disposed) {
        const v = this.snapshot.view
        const busy = v?.refreshing || v?.loginAttempt || v?.connections.some(c => ['connecting', 'pairing', 'reconnecting'].includes(c.phase) || c.mirror.state === 'syncing' || c.mirror.sessions.some(session => session.upload))
        const interval = this.errors ? Math.min(15_000, 500 * 2 ** Math.min(this.errors, 5))
          : document.hidden ? 4000 : busy ? 300 : v?.connections.length ? 450 : this.inSettings ? 1200 : 6000
        this.timer = window.setTimeout(this.refresh, this.again ? 0 : interval)
        this.again = false
      }
    }
  }
  dispose = () => {
    this.disposed = true
    window.clearTimeout(this.timer)
    for (const life of this.connections.values()) life.abort()
    this.connections.clear()
    this.listeners.clear()
    this.workspaces.clear()
    document.removeEventListener('visibilitychange', this.refresh)
    window.removeEventListener('focus', this.refresh)
    window.removeEventListener('online', this.refresh)
  }
}
