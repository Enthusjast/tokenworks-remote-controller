import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { capabilityFor } from '../vendor/companion-protocol/state.js'
import { PendingInteractions } from './approval-policy.js'
import { promptParts, imagePreview } from './attachments.js'
import { MirrorHistory } from './mirror-history.js'
import { isDirectoryGroup, MirrorWorkspaces } from './mirror-workspaces.js'
import { publishMirror } from './mirror.js'
import { codeOf } from './problems.js'

const MAX_SESSIONS = 20
const PARALLEL = 4
const fail = (code, message = code) => Object.assign(new Error(message), { code })

// Keep only structural diagnostics, never a peer's message, session title, stack or local path.
function syncIssue(stage, error) {
  const code = ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOENT', 'ERR_MODULE_NOT_FOUND'].includes(error?.code)
    ? error.code : codeOf(error, error instanceof TypeError ? 'type-error' : 'internal')
  return { stage, code }
}

// Only reduce the page on a confirmed size error. Do not retry permissions, timeouts or arbitrary bad requests.
async function readPage(c, method, params, limit, current) {
  for (;;) {
    try { return await c.channel.request(method, { ...params, limit }) }
    catch (error) {
      if (error.code !== 'too-large' || limit <= 1 || !current()) throw error
      limit = Math.floor(limit / 2)
    }
  }
}

/** A 端镜像会话 id：按主机与 B 的会话 id 命名空间化，不与 A 的本地会话冲突。 */
export function mirrorSessionId(hostId, sessionId) {
  const digest = createHash('sha256').update(`${hostId}\0${sessionId}`).digest('base64url').slice(0, 12)
  const readable = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(-24)
  return `remote-${digest}-${readable}`
}

/** A connection owns its watch routes and tasks. A mirror can survive several connections. */
export class MirrorHost {
  #ctx
  #directory
  #log
  #publish
  #onChange
  #onOwnership
  #schedule
  #historyLimit
  #host
  #connection
  #workspaces
  #index = new Map()
  #entries = new Map()
  #retiring = new Map()
  #pending = new PendingInteractions()
  #selected
  #requested = new Map()
  #created = new Map()
  #uncertainCreates = new Map()
  #search = new Map()
  #capabilities = []
  #lastSyncAt
  #failure
  #stopping

  constructor(ctx, { directory, log = () => {}, publish = publishMirror, onChange = () => {}, onOwnership, schedule = task => task(), historyLimit = 50 }) {
    this.#ctx = ctx
    this.#directory = directory
    this.#log = log
    this.#publish = publish
    this.#onChange = onChange
    this.#onOwnership = onOwnership
    this.#schedule = schedule
    this.#historyLimit = historyLimit
  }

  get sessions() { return [...this.#entries.keys()] }
  get stopped() { return this.#stopping !== undefined }
  get workspaces() { return this.#workspaces?.list ?? [] }
  remoteWorkspaceOf(id) { return this.#workspaces?.remoteId(id) }
  pending() { return this.#pending.snapshot(this.#index) }

  status() {
    const c = this.#connection
    const sessions = []
    const metrics = {}
    const failures = new Map(c?.problems)
    let loaded = 0
    let failed = 0
    for (const [id, entry] of this.#entries) {
      const { summary, phase, mirror, history, workspace, upload } = entry
      if (phase === 'live') loaded++
      if (phase === 'failed') {
        failed++
        failures.set(`${entry.failure.stage}:${entry.failure.code}`, entry.failure)
      }
      const issues = mirror?.agent.issues ?? []
      for (const [key, value] of Object.entries(mirror?.agent.metrics ?? {})) metrics[key] = (metrics[key] ?? 0) + value
      sessions.push({
        id, localId: entry.id, title: summary.title ?? '', workspaceId: summary.workspaceId,
        workspaceTitle: workspace?.title ?? summary.workspaceId, model: summary.model?.label ?? '',
        state: phase === 'live' ? summary.state : phase, hasMore: history.hasMore, updatedAt: summary.updatedAt ?? 0,
        issues: phase === 'failed' ? [...issues, { code: 'mirror-failed' }] : issues, ...(upload && { upload }),
      })
    }
    const total = sessions.length
    const problem = this.#failure ?? (failed || c?.problems.size ? 'mirror-failed' : undefined)
    const state = this.#failure ? 'failed' : !c ? 'paused' : !c.indexed || c.watches.get('sessions')?.changed || loaded + failed < total ? 'syncing'
      : failed && !loaded ? 'failed' : problem ? 'partial' : 'ready'
    return { state, total, loaded, subscriptions: c?.subs.size ?? 0, capabilities: this.#capabilities, sessions, metrics,
      ...(problem && { problem }), ...(failures.size && { failures: [...failures.values()] }),
      ...(this.#lastSyncAt && { lastSyncAt: this.#lastSyncAt }) }
  }

  start(context) {
    if (this.#host || this.stopped) return Promise.reject(fail('not-connected'))
    return this.#connect(context)
  }

  async resume(context) {
    if (this.stopped || this.#connection || !this.#host) throw fail('not-connected')
    if (context.host.id !== this.#host.id || context.host.namespace !== this.#host.namespace) {
      await this.stop()
      throw fail('not-connected')
    }
    await this.#connect(context)
  }

  async #connect({ channel, hello, host }) {
    this.#host = host
    this.#failure = undefined
    this.#capabilities = hello?.capabilities ?? []
    const c = this.#connection = {
      channel, hello, active: 0, creating: new Set(), indexed: false, tasks: new Set(), problems: new Map(), watches: new Map(), subs: new Map(),
      usable: Promise.withResolvers(), failedUnsubscribes: new Set(),
    }
    try {
      for (const method of ['sessions.list', 'sessions.open', 'sessions.prompt']) this.#require(c, method)
      const registry = this.#ctx.get('workspaceRegistry')
      if (!registry) throw fail('mirror-failed', 'mirror requires the workspaceRegistry service')
      this.#workspaces ??= new MirrorWorkspaces(registry, id => join(this.#directory, this.#localId(`workspace-${id}`)), host.name)
      const workspaces = this.#refresh(c)
      this.#watch(c, 'sessions')
      for (const kind of ['approvals', 'questions']) if (this.#can(c, `${kind}.watch`)) this.#watch(c, kind)
      await c.usable.promise
      this.#check(c)
      if (!c.indexed) throw Object.assign(fail('mirror-failed'), { syncFailure: c.problems.get('sessions') })
      if (!this.#entries.size) await workspaces
      this.#check(c)
    } catch (error) {
      if (c === this.#connection) {
        this.#failure = error.code === 'capability-missing' ? error.code : 'mirror-failed'
        this.#onChange()
      }
      throw error
    }
  }

  #localId(id) { return mirrorSessionId(this.#host.namespace ?? this.#host.id, id) }
  #can(c, method) { return !c.hello || this.#capabilities.includes(capabilityFor(method)) }
  #require(c, method) {
    if (!this.#can(c, method)) throw fail('capability-missing', `the target computer does not offer ${capabilityFor(method)}`)
  }
  #check(c) {
    if (!c || c !== this.#connection) throw fail('not-connected', 'the target computer is not connected')
  }

  #track(c, task) {
    c.tasks.add(task)
    const done = () => c.tasks.delete(task)
    task.then(done, done)
    return task
  }

  async ready() {
    const c = this.#connection
    while (c && c === this.#connection && c.tasks.size) await Promise.allSettled(c.tasks)
    await Promise.all(this.#retiring.values())
  }

  #problem(c, kind, stage, error) {
    if (c !== this.#connection) return
    const issue = syncIssue(stage, error)
    c.problems.set(kind, issue)
    this.#log(`mirror ${stage}: ${issue.code}`)
    this.#onChange()
  }

  #refresh(c) {
    if (!this.#can(c, 'workspaces.list') || c !== this.#connection) return
    if (c.refreshing) return c.refreshing
    const task = this.#workspaces.refresh(c.channel, this.#host.name, () => new Set([...this.#entries.values()].map(entry => entry.summary.workspaceId)))
      .then(() => {
        if (c === this.#connection) { c.problems.delete('workspaces'); this.#onChange() }
      }, error => this.#problem(c, 'workspaces', 'workspaces.list', error))
      .finally(() => { c.refreshing = undefined })
    return c.refreshing = this.#track(c, task)
  }

  #watch(c, kind) {
    const route = { kind, changed: new Set() }
    c.watches.set(kind, route)
    const run = async () => {
      await c.channel.request(`${kind}.watch`, {}, result => {
        if (c !== this.#connection || c.watches.get(kind) !== route) return this.#unsubscribe(c, result.sub)
        route.sub = result.sub
        c.subs.set(result.sub, route)
        if (kind !== 'sessions') {
          const map = this.#pending[kind]
          map.clear()
          for (const item of result.items) if (c.watches.get('sessions')?.changed || this.#index.has(item.sessionId)) map.set(item.id, item)
        }
      })
      if (kind === 'sessions') await this.#list(c, route)
      if (c !== this.#connection || c.watches.get(kind) !== route) return
      c.problems.delete(kind)
      this.#reconcile(c)
    }
    return this.#track(c, run().catch(error => {
      if (c.watches.get(kind) !== route || c !== this.#connection) return
      c.watches.delete(kind)
      if (c.subs.delete(route.sub)) this.#unsubscribe(c, route.sub)
      this.#problem(c, kind, kind === 'sessions' && route.sub !== undefined ? 'sessions.list' : `${kind}.watch`, error)
      if (kind === 'sessions') c.usable.resolve()
    }))
  }

  async #list(c, route) {
    // Updates and removals observed after watch registration take precedence over older list pages.
    const listed = new Set()
    const cursors = new Set()
    let cursor
    do {
      if (c !== this.#connection || c.watches.get('sessions') !== route) return
      if (cursors.has(cursor)) throw fail('mirror-failed')
      cursors.add(cursor)
      const result = await readPage(c, 'sessions.list', cursor ? { cursor } : {}, 200,
        () => c === this.#connection && c.watches.get('sessions') === route)
      if (c !== this.#connection || c.watches.get('sessions') !== route) return
      for (const item of result.items) {
        listed.add(item.id)
        if (!route.changed.has(item.id)) this.#update(item)
      }
      cursor = result.nextCursor
      // A large archive must not postpone the first usable session until its last cursor.
      if (cursor && !c.indexed && !this.#entries.size && this.#index.size) {
        c.indexed = true
        this.#reconcile(c)
      }
    } while (cursor)
    if (c !== this.#connection || c.watches.get('sessions') !== route) return
    for (const id of this.#index.keys()) if (!listed.has(id) && !route.changed.has(id)) this.#remove(c, id)
    route.changed = undefined
    c.indexed = true
    for (const map of [this.#pending.approvals, this.#pending.questions]) {
      for (const [id, item] of map) if (!this.#index.has(item.sessionId)) map.delete(id)
    }
    this.#lastSyncAt = Date.now()
  }

  accept(frame, channel = this.#connection?.channel) {
    const c = this.#connection
    if (!c || channel !== c.channel || !frame) return
    const { sub, event, data } = frame
    const route = c.subs.get(sub)
    if (!route) return
    const { entry, kind } = route
    if (event === 'sub.end') {
      c.subs.delete(sub)
      if (entry) {
        entry.route = undefined
        if (data.reason === 'removed') this.#remove(c, entry.summary.id)
        else this.#pauseEntry(entry)
      } else {
        c.watches.delete(kind)
        if (kind !== 'sessions') this.#pending[kind].clear()
        c.problems.set(kind, { stage: `${kind}.watch`, code: 'subscription-ended' })
        this.#watch(c, kind)
      }
      this.#reconcile(c)
      return
    }
    if (kind === 'sessions') {
      if (event === 'session.remove') this.#remove(c, data.id)
      else if (event === 'session.upsert') {
        route.changed?.add(data.id)
        this.#update(data)
        if (this.#can(c, 'workspaces.list') && !isDirectoryGroup(data.workspaceId)) {
          this.#workspaces.check(data.workspaceId, () => this.#refresh(c))
        }
      } else return
    } else if (entry) {
      if (event === 'session.summary') {
        if (data.id !== entry.summary.id) return
        c.watches.get('sessions')?.changed?.add(data.id)
        this.#update(data)
      } else {
        if (entry.phase !== 'live') route.buffer.push(frame)
        else this.#apply(entry, frame)
        return
      }
    } else {
      const prefix = kind === 'approvals' ? 'approval' : 'question'
      const pending = this.#pending[kind]
      if (event === `${prefix}.resolved`) pending.delete(data.id)
      else if (event === `${prefix}.add` || kind === 'questions' && event === 'question.update') {
        if (!c.watches.get('sessions')?.changed && !this.#index.has(data.sessionId)) return
        pending.set(data.id, data)
      } else return
    }
    this.#reconcile(c)
  }

  #update(summary) {
    const current = this.#index.get(summary.id)
    if (current && current.updatedAt > summary.updatedAt) return
    // The host may finish publishing a pre-attachment summary after the create response or open.
    // It still carries useful state, but its fallback directory is weaker than a registered owner.
    if (current && isDirectoryGroup(summary.workspaceId) && !isDirectoryGroup(current.workspaceId)) {
      summary = { ...summary, workspaceId: current.workspaceId }
    }
    if (!current && isDirectoryGroup(summary.workspaceId)) {
      // The upsert carries no request id. Only new directory ids seen during this request are
      // candidates; a timeout must not freeze unrelated sessions arriving later.
      for (const request of this.#connection.creating) request.candidates.add(summary.id)
    }
    this.#index.set(summary.id, summary)
    const entry = this.#entries.get(summary.id)
    if (!entry) return
    entry.summary = summary
    if (entry.phase === 'live') this.#applySummary(entry)
  }

  #remove(c, id) {
    c.watches.get('sessions')?.changed?.add(id)
    this.#index.delete(id)
    for (const request of c.creating) request.candidates.delete(id)
    for (const request of this.#uncertainCreates.values()) request.candidates.delete(id)
    this.#search.delete(id)
    this.#pending.drop(id)
    if (this.#selected === id) this.#selected = undefined
    for (const [workspaceId, created] of this.#created) if (created === id) this.#created.delete(workspaceId)
    const entry = this.#entries.get(id)
    if (entry) this.#retire(c, entry)
    else this.#requested.get(id)?.reject(fail('not-found'))
  }

  #awaitingOwner(c, item) {
    if (!isDirectoryGroup(item.workspaceId)) return false
    for (const request of c.creating) if (request.candidates.has(item.id)) return true
    for (const request of this.#uncertainCreates.values()) if (request.candidates.has(item.id)) return true
    return false
  }

  #priorities(c) {
    const active = new Set()
    for (const item of this.#pending.approvals.values()) active.add(item.sessionId)
    for (const item of this.#pending.questions.values()) if (!item.late) active.add(item.sessionId)
    for (const [id, entry] of this.#entries) {
      const agent = entry.mirror?.agent
      if (agent?.inbox?.hasPending || agent?.issues?.length) active.add(id)
    }
    const priority = item => {
      if (this.#requested.has(item.id)) return 3
      if (this.#selected === item.id) return 2
      return Number(active.has(item.id) || item.state === 'running' || item.state === 'waiting' || item.pending?.approvals > 0 || item.pending?.questions > 0)
    }
    // Rank only the bounded working set, not the whole archive. Ties keep the list's order.
    const top = []
    const ranks = []
    for (const item of this.#index.values()) {
      if (this.#awaitingOwner(c, item)) continue
      const rank = priority(item)
      let at = top.length
      while (at && (ranks[at - 1] < rank || ranks[at - 1] === rank && top[at - 1].updatedAt < item.updatedAt)) at--
      if (at === MAX_SESSIONS) continue
      top.splice(at, 0, item)
      ranks.splice(at, 0, rank)
      if (top.length > MAX_SESSIONS) { top.pop(); ranks.pop() }
    }
    return top
  }

  #reconcile(c) {
    if (c !== this.#connection || !c.indexed) return
    const ordered = this.#priorities(c)
    const wanted = c.order = new Set(ordered.map(summary => summary.id))
    for (const [id, entry] of this.#entries) if (!wanted.has(id)) this.#retire(c, entry)
    for (const summary of ordered) {
      let entry = this.#entries.get(summary.id)
      if (!entry) {
        entry = { id: this.#localId(summary.id), summary, history: new MirrorHistory(this.#historyLimit), phase: 'queued' }
        this.#entries.set(summary.id, entry)
      }
      if (entry.phase === 'paused') entry.phase = 'queued'
    }
    this.#pump(c)
  }

  #pump(c) {
    if (c !== this.#connection) return
    for (const id of c.order) {
      const entry = this.#entries.get(id)
      if (entry.phase === 'live') c.usable.resolve()
      if (entry.phase === 'queued' && c.active < PARALLEL) this.#load(c, entry)
    }
    if (!c.active) c.usable.resolve()
    this.#onChange()
  }

  #load(c, entry) {
    const summary = entry.summary
    const route = { kind: 'items', entry, buffer: [] }
    let stage = 'workspace.register'
    entry.route = route
    entry.phase = 'attaching'
    c.active++
    const current = () => c === this.#connection && entry.route === route
    const load = async () => {
      if (!current()) return
      const retiring = this.#retiring.get(summary.id)
      if (retiring) await retiring
      if (!current()) return
      if (!entry.publishing) {
        if (c.refreshing) await c.refreshing
        if (!current()) return
        if (this.#can(c, 'workspaces.list') && !c.problems.has('workspaces')) {
          await this.#workspaces.check(entry.summary.workspaceId, () => this.#refresh(c))
          if (!current()) return
        }
        entry.publishing = this.#publishEntry(entry, value => { stage = value })
      }
      await entry.publishing
      if (!current()) return
      entry.phase = 'replaying'
      stage = 'sessions.open'
      const subscribe = result => {
        // DeviceChannel can deliver events from the same frame batch before the promise resumes.
        if (!current()) return this.#unsubscribe(c, result.sub)
        route.sub = result.sub
        c.subs.set(result.sub, route)
      }
      // The peer attaches a subscriber *before* encoding the response. Never probe with a large
      // snapshot or retry open on this transport: an encoding failure returns no sub to release.
      const params = { sessionId: summary.id, limit: 1, ...entry.history.resumeParams() }
      let opened
      try { opened = await c.channel.request('sessions.open', params, subscribe) }
      catch (error) {
        if (current() && params.sinceSeq && error.code === 'too-large') entry.history.requireSnapshot()
        throw error
      }
      if (!current()) return
      if (opened.summary.id !== summary.id) throw fail('mirror-failed')
      if (opened.mode === 'snapshot' && opened.hasMore && opened.items.length < this.#historyLimit) {
        stage = 'sessions.page'
        const pages = [opened.items]
        let count = opened.items.length
        while (opened.hasMore && count < this.#historyLimit) {
          const beforeSeq = pages.at(-1)[0]?.seq
          if (!beforeSeq) throw fail('invalid-response')
          const page = await readPage(c, 'sessions.page', { sessionId: summary.id, beforeSeq }, this.#historyLimit - count, current)
          if (!current()) return
          if (page.items.at(-1)?.seq >= beforeSeq || !page.items.length && page.hasMore) throw fail('invalid-response')
          pages.push(page.items)
          count += page.items.length
          opened.hasMore = page.hasMore
        }
        opened.items = pages.reverse().flat()
      }
      stage = 'session.replay'
      if (entry.summary === summary || opened.summary.updatedAt > entry.summary.updatedAt) this.#update(opened.summary)
      const agent = entry.mirror.agent
      agent.setModel(entry.summary.model)
      let turnId
      entry.history.open(opened, item => {
        if (!entry.initialized && turnId !== item.turnId) {
          if (turnId !== undefined) agent.endHistory()
          turnId = item.turnId
          agent.beginHistory(turnId)
        }
        agent.applyItem(item)
      })
      if (turnId !== undefined && entry.summary.state === 'idle') agent.endHistory()
      entry.initialized = true
      for (const frame of route.buffer) this.#apply(entry, frame)
      route.buffer = undefined
      stage = 'session.summary'
      this.#applySummary(entry)
      entry.phase = 'live'
      agent.setPaused(false)
      this.#lastSyncAt = Date.now()
      this.#requested.get(summary.id)?.resolve(entry)
    }
    const task = Promise.resolve().then(() => this.#schedule(load)).catch(error => {
      if (!current()) return
      if ((stage === 'sessions.open' || stage === 'sessions.page') && error.code === 'not-found') {
        // A removal can race the initial list even if no separate remove event arrives.
        this.#remove(c, summary.id)
        this.#reconcile(c)
        return
      }
      this.#release(c, entry)
      entry.phase = 'failed'
      entry.failure = syncIssue(stage, error)
      entry.mirror?.agent.setPaused(true)
      this.#requested.get(entry.summary.id)?.reject(fail('mirror-failed'))
      this.#log(`mirror ${stage}: ${entry.failure.code}`)
    }).finally(() => {
      c.active--
      this.#pump(c)
    })
    this.#track(c, task)
  }

  async #publishEntry(entry, stage) {
    // A newer summary can arrive while ensure() is pending, but cannot change this Session's cwd.
    entry.boundWorkspaceId = entry.summary.workspaceId
    const workspace = entry.workspace = await this.#workspaces.ensure(entry.boundWorkspaceId)
    if (entry.phase === 'retiring') return
    stage('session.publish')
    entry.mirror = await this.#publish(this.#ctx, {
      id: entry.id, cwd: workspace.path ?? this.#directory, createdAt: entry.summary.createdAt ?? Date.now(),
      createSource: () => this.#source(entry), onOwnership: this.#onOwnership,
    })
    if (entry.phase === 'retiring') return
    entry.mirror.agent.setPaused(true)
    stage('workspace.attach')
    await workspace.detachSession(entry.id)
    if (entry.phase !== 'retiring') await workspace.attachSession(entry.id)
  }

  #applySummary(entry) {
    const { summary, mirror } = entry
    mirror.agent.setModel(summary.model)
    mirror.agent.setRunning(summary.state !== 'idle')
    if (summary.title && entry.title !== summary.title) {
      entry.title = summary.title
      this.#ctx.get('sessionTitle')?.rename?.(mirror.session, summary.title)
    }
  }

  #apply(entry, { event, data }) {
    const { history, mirror } = entry
    if (event === 'item.add' || event === 'item.update') {
      const hadMore = history.hasMore
      history.upsert(data, item => mirror.agent.applyItem(item))
      if (!hadMore && history.hasMore) this.#onChange()
    } else if (event === 'item.delta') history.delta(data, delta => mirror.agent.applyDelta(delta))
  }

  #source(entry) {
    const sessionId = entry.summary.id
    return {
      changed: () => { if (entry.phase !== 'retiring') this.#onChange() },
      prompt: async ({ requestId, mode, message }) => {
        const c = this.#live(entry)
        try {
          const parts = await promptParts(this.#ctx, c.channel, c.hello, message, requestId, upload => {
            if (c === this.#connection && entry.phase === 'live') { entry.upload = upload; this.#onChange() }
          })
          this.#check(c)
          this.#live(entry)
          await c.channel.request('sessions.prompt', { sessionId, requestId, mode, parts })
        } finally {
          if (c === this.#connection && entry.upload) { entry.upload = undefined; this.#onChange() }
        }
      },
      cancel: async () => {
        const c = this.#live(entry)
        this.#require(c, 'sessions.cancel')
        await c.channel.request('sessions.cancel', { sessionId })
      },
    }
  }

  #live(entry) {
    const c = this.#connection
    this.#check(c)
    if (entry?.phase !== 'live') throw fail('not-connected')
    return c
  }

  async retry(sessionId, requestId) {
    const entry = this.#entries.get(sessionId)
    this.#live(entry)
    await entry.mirror.agent.retry(requestId)
  }

  async retrySync() {
    const c = this.#connection
    this.#check(c)
    if (this.#failure && !c.problems.has('sessions')) throw fail(this.#failure)
    this.#failure = undefined
    for (const key of c.problems.keys()) {
      if (key === 'workspaces') this.#refresh(c)
      else if (key === 'unsubscribe') {
        for (const sub of c.failedUnsubscribes) this.#unsubscribe(c, sub)
      } else if (!c.watches.has(key)) this.#watch(c, key)
    }
    for (const entry of this.#entries.values()) if (entry.phase === 'failed') this.#resetFailed(c, entry)
    this.#reconcile(c)
    await this.ready()
    this.#check(c)
    if (!c.indexed) { this.#failure = 'mirror-failed'; throw fail(this.#failure) }
  }

  #resetFailed(c, entry) {
    if (!entry.initialized) this.#retire(c, entry)
    else entry.phase = 'queued'
  }

  async decide(id, decision) {
    const c = this.#connection
    await this.#pending.decide(c?.channel, this.#index, id, decision)
    this.#check(c)
    this.#reconcile(c)
  }

  async answer(id, answers) {
    const c = this.#connection
    await this.#pending.answer(c?.channel, this.#index, id, answers)
    this.#check(c)
    this.#reconcile(c)
  }

  async page(sessionId, beforeSeq) {
    const entry = this.#entries.get(sessionId)
    const c = this.#live(entry)
    if (beforeSeq === undefined) return entry.history.recent()
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) throw fail('bad-request')
    const route = entry.route
    const result = await readPage(c, 'sessions.page', { sessionId, beforeSeq }, this.#historyLimit, () => entry.route === route)
    if (entry.route !== route) throw fail('not-connected')
    return entry.history.older(result, beforeSeq)
  }

  async image(sessionId, attachmentId, variant) {
    const entry = this.#entries.get(sessionId)
    const c = this.#live(entry)
    this.#require(c, 'attachments.get')
    if (variant !== 'thumb' && variant !== 'full' || !entry.history.includesImage(attachmentId)) throw fail('attachment-unavailable')
    const route = entry.route
    const image = await imagePreview(c.channel, c.hello, attachmentId, variant)
    if (entry.route !== route || !entry.history.includesImage(attachmentId)) throw fail('attachment-unavailable')
    return image
  }

  async models() {
    const c = this.#connection
    this.#check(c)
    this.#require(c, 'models.list')
    const { items } = await c.channel.request('models.list')
    this.#check(c)
    c.models = new Set(items.map(item => item.id))
    return items.map(({ id, label }) => ({ id, label }))
  }

  async selectModel(id, modelId) {
    const entry = this.#entries.get(id)
    const c = this.#live(entry)
    this.#require(c, 'sessions.setModel')
    if (!c.models?.has(modelId)) throw fail('bad-request')
    if (entry.summary.state !== 'idle') throw fail('busy')
    await c.channel.request('sessions.setModel', { sessionId: id, modelId })
    this.#check(c)
    // Only a subsequent remote summary can confirm the effective model.
  }

  async search(query) {
    const c = this.#connection
    this.#check(c)
    this.#require(c, 'sessions.search')
    const { items } = await c.channel.request('sessions.search', { query })
    this.#check(c)
    this.#search = new Map(items.map(item => [item.id, item]))
    return items.map(({ id, title, workspaceId, updatedAt }) => ({ id, title, workspaceId, updatedAt }))
  }

  onOpen(localId) {
    const id = [...this.#entries].find(([, entry]) => entry.id === localId)?.[0]
    if (id === this.#selected) return
    this.#selected = id
    if (this.#connection) this.#reconcile(this.#connection)
  }

  async openSession(id) {
    const c = this.#connection
    this.#check(c)
    const summary = this.#index.get(id) ?? this.#search.get(id)
    if (!summary) throw fail('not-found')
    if (this.#awaitingOwner(c, summary)) throw fail('busy')
    const pending = this.#requested.get(id)
    if (pending) return { sessionId: (await pending.promise).id }
    if (this.#requested.size >= MAX_SESSIONS) throw fail('busy')
    const entry = this.#entries.get(id)
    if (entry?.phase === 'failed') this.#resetFailed(c, entry)
    this.#index.set(id, summary)
    c.watches.get('sessions')?.changed?.add(id)
    const request = Promise.withResolvers()
    this.#requested.set(id, request)
    this.#selected = id
    try {
      this.#reconcile(c)
      if (entry?.phase === 'live') request.resolve(entry)
      const loaded = await request.promise
      this.#check(c)
      this.#live(loaded)
      return { sessionId: loaded.id }
    } finally {
      if (this.#requested.get(id) === request) this.#requested.delete(id)
    }
  }

  async createBlankSession(workspaceId) {
    const c = this.#connection
    this.#check(c)
    this.#require(c, 'sessions.create')
    if (typeof workspaceId !== 'string' || !workspaceId) throw fail('bad-request', 'mirror: a remote workspace is required to create a session')
    if (!this.workspaces.some(workspace => workspace.remoteWorkspaceId === workspaceId)) throw fail('not-found')
    let id = this.#created.get(workspaceId)
    if (!id) {
      const retry = this.#uncertainCreates.get(workspaceId)
      const request = retry ?? { requestId: randomUUID(), candidates: new Set() }
      this.#uncertainCreates.delete(workspaceId)
      c.creating.add(request)
      try {
        const result = await c.channel.request('sessions.create', { workspaceId, requestId: request.requestId })
        this.#check(c)
        id = result.sessionId
        // Match by the returned session id, not event order: concurrent creates may finish in reverse.
        const early = this.#index.get(id)
        const owner = !early || isDirectoryGroup(early.workspaceId) ? workspaceId : early.workspaceId
        const confirmed = { ...early, id, workspaceId: owner }
        this.#index.set(id, confirmed)
        // An upsert first seen after a timeout could already be published. Retire its physical
        // registration even if a newer summary already reports the correct workspace.
        const entry = this.#entries.get(id)
        if (entry?.boundWorkspaceId && entry.boundWorkspaceId !== owner) this.#retire(c, entry)
        else if (entry) entry.summary = confirmed
        this.#created.set(workspaceId, id)
      } catch (error) {
        // A replay while the original is still running is rate-limited by the request ledger.
        if (!this.stopped && (error.uncertain || retry && error.code === 'rate-limited')) {
          this.#uncertainCreates.set(workspaceId, request)
        }
        throw error
      } finally {
        c.creating.delete(request)
        if (!id) this.#reconcile(c)
      }
    }
    try {
      const session = await this.openSession(id)
      if (this.#created.get(workspaceId) === id) this.#created.delete(workspaceId)
      return session
    } catch (error) {
      if (c !== this.#connection || !this.#index.has(id)) throw error
      throw fail('session-created-sync-pending')
    }
  }

  #pauseEntry(entry) {
    entry.phase = 'paused'
    entry.upload = entry.route = undefined
    entry.history.resetDeltas()
    entry.mirror?.agent.setPaused(true)
  }

  pause() {
    const c = this.#connection
    if (!c) return
    this.#connection = undefined
    c.usable.resolve()
    c.subs.clear()
    c.watches.clear()
    this.#workspaces?.disconnect()
    this.#pending = new PendingInteractions()
    this.#search.clear()
    this.#failure = undefined
    for (const { reject } of this.#requested.values()) reject(fail('not-connected'))
    this.#requested.clear()
    for (const entry of this.#entries.values()) this.#pauseEntry(entry)
    this.#onChange()
  }

  #unsubscribe(c, sub) {
    // A retired open can return after local teardown on a still-live channel. A dropped connection owns no routes.
    if (c !== this.#connection && !c.stopping) return
    const send = async () => {
      try { await c.channel.request('unsubscribe', { sub }) }
      catch (error) {
        if (c !== this.#connection) return
        if (error.code !== 'not-found') {
          c.failedUnsubscribes.add(sub)
          this.#problem(c, 'unsubscribe', 'unsubscribe', error)
          return
        }
      }
      if (c.failedUnsubscribes.delete(sub) && !c.failedUnsubscribes.size && c === this.#connection) {
        c.problems.delete('unsubscribe')
        this.#onChange()
      }
    }
    this.#track(c, send())
  }

  #release(c, entry) {
    const sub = entry.route?.sub
    entry.route = undefined
    if (sub !== undefined && c.subs.delete(sub)) this.#unsubscribe(c, sub)
  }

  #retire(c, entry) {
    const id = entry.summary.id
    entry.phase = 'retiring'
    this.#entries.delete(id)
    c?.order?.delete(id)
    this.#requested.get(id)?.reject(fail('not-found'))
    if (c) this.#release(c, entry)
    const previous = this.#retiring.get(id)
    const teardown = async () => {
      if (previous) await previous
      // Includes any workspace attach still in flight. A new registration of this id waits for teardown.
      try { await entry.publishing } catch { this.#log('mirror publishing failed') }
      try { await entry.workspace?.detachSession(entry.id) } catch { this.#log('mirror detach failed') }
      try { await entry.mirror?.dispose() } catch { this.#log('mirror dispose failed') }
    }
    const task = teardown().finally(() => { if (this.#retiring.get(id) === task) this.#retiring.delete(id) })
    this.#retiring.set(id, task)
  }

  stop() {
    if (this.#stopping) return this.#stopping
    const c = this.#connection
    if (c) {
      c.stopping = true
      for (const sub of c.subs.keys()) this.#unsubscribe(c, sub)
    }
    this.pause()
    for (const entry of this.#entries.values()) this.#retire(undefined, entry)
    this.#index.clear()
    this.#created.clear()
    this.#uncertainCreates.clear()
    this.#stopping = Promise.all([this.#workspaces?.settled(), ...this.#retiring.values()]).then(() => this.#onChange())
    return this.#stopping
  }
}
