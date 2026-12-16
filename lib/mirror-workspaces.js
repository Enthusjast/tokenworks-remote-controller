import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const REFRESH_INTERVAL = 30_000
const RELIST_THROTTLE = 1_000
const PLACEHOLDER_LIMIT = 20
const mutations = new Map()

// The bridge's DshAdapter.cwdWorkspace uses the first 16 base64url characters of SHA-256(cwd).
// A directory group can be real, but it can also be the brief gap before workspace.attachSession.
export const isDirectoryGroup = id => /^cwd_[\w-]{16}$/.test(id)

/** Serialize registration and explicit cleanup by the canonical placeholder, not a transient registry id. */
export function withWorkspaceLock(path, task) {
  const previous = mutations.get(path) ?? Promise.resolve()
  const run = previous.then(() => task(), () => task()).finally(() => {
    if (mutations.get(path) === run) mutations.delete(path)
  })
  mutations.set(path, run)
  return run
}

async function verifyDirectory(path) {
  // lstat, not stat: DSH follows links and might otherwise reuse and retitle an unrelated local workspace.
  if (!(await lstat(path)).isDirectory()) throw new Error('invalid mirror workspace directory')
}

/** Only register the first few empty workspaces. Any referenced workspace is registered on demand. */
export class MirrorWorkspaces {
  #registry
  #pathFor
  #name
  #records = new Map()
  #creating = new Map()
  #remote = new Map()
  #relist
  #timer
  #lastRefresh = 0
  #lastUnknown = 0

  constructor(registry, pathFor, name) {
    this.#registry = registry
    this.#pathFor = pathFor
    this.#name = name
  }

  get list() {
    const items = []
    for (const remoteWorkspaceId of this.#records.keys()) {
      const workspace = this.#current(remoteWorkspaceId)
      if (workspace) items.push({ id: workspace.id, path: workspace.path, title: workspace.title, remoteWorkspaceId })
    }
    return items
  }

  remoteId(id) {
    for (const [remoteId, workspace] of this.#records) if (workspace.id === id && this.#current(remoteId)) return remoteId
  }

  #current(id) {
    const record = this.#records.get(id)
    if (!record || !this.#registry.get) return record
    const current = this.#registry.get(record.id)
    if (current?.path === record.path) return current
    this.#records.delete(id)
  }

  settled() { return Promise.allSettled(this.#creating.values()) }

  disconnect() {
    clearTimeout(this.#timer)
    this.#timer = this.#relist = undefined
    this.#lastUnknown = 0
  }

  /** Coalesce newly discovered ids, including late ones that arrive just after the previous response. */
  check(id, refresh) {
    if (this.#relist || this.#timer) return this.#relist
    const now = Date.now()
    if (this.#remote.has(id)) {
      if (now - this.#lastRefresh >= REFRESH_INTERVAL) return refresh()
      return
    }
    const delay = this.#lastUnknown + RELIST_THROTTLE - now
    if (delay > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined
        this.#lastUnknown = Date.now()
        refresh()
      }, delay)
      this.#timer.unref?.()
      return
    }
    this.#lastUnknown = now
    return refresh()
  }

  refresh(channel, name, referenced) {
    if (this.#relist) return this.#relist
    const task = Promise.resolve().then(async () => {
      if (this.#relist !== task) return
      const { items } = await channel.request('workspaces.list')
      if (this.#relist !== task) return
      this.#lastRefresh = Date.now()
      this.#name = name
      this.#remote = new Map(items.map(item => [item.id, item]))
      const wanted = referenced()
      for (const id of this.#records.keys()) {
        if (!wanted.has(id) && !this.#remote.has(id)) this.#records.delete(id)
      }
      // Retitle existing records without changing their ids or detaching their sessions.
      for (const id of this.#records.keys()) {
        if (this.#relist !== task) return
        const workspace = this.#current(id)
        if (workspace && this.#remote.has(id)) await this.#retitle(workspace, id)
      }
      // Only registered workspaces can be empty. Materialize directory groups on demand, once
      // the owning session is known, never from a workspace snapshot taken mid-create.
      const initial = []
      for (const item of items) {
        if (!isDirectoryGroup(item.id)) initial.push(item)
        if (initial.length === PLACEHOLDER_LIMIT) break
      }
      for (let i = 0; i < initial.length && this.#relist === task; i += 4) {
        await Promise.all(initial.slice(i, i + 4).map(item => this.ensure(item.id)))
      }
    }).finally(() => { if (this.#relist === task) this.#relist = undefined })
    this.#relist = task
    return task
  }

  #title(id) { return `${this.#name}-${this.#remote.get(id)?.title.trim() || id}` }

  async #retitle(workspace, id) {
    const title = this.#title(id)
    if (workspace.title !== title) await workspace.setTitle(title)
  }

  async #create(id) {
    const path = this.#pathFor(id)
    await mkdir(path, { recursive: true, mode: 0o700 })
    const canonical = join(await realpath(dirname(path)), basename(path))
    return withWorkspaceLock(canonical, async () => {
      await verifyDirectory(canonical)
      const workspace = await this.#registry.create(canonical, this.#title(id))
      if (workspace.path !== canonical) throw new Error('invalid mirror workspace path')
      await this.#retitle(workspace, id)
      this.#records.set(id, workspace)
      const current = this.#current(id)
      if (!current) throw new Error('mirror workspace removed during creation')
      return current
    })
  }

  async #resolve(id) {
    const known = this.#current(id)
    if (!known) return this.#create(id)
    await verifyDirectory(known.path)
    return this.#current(id) ?? this.#create(id)
  }

  ensure(id) {
    let creation = this.#creating.get(id)
    if (!creation) {
      creation = this.#resolve(id).finally(() => this.#creating.delete(id))
      this.#creating.set(id, creation)
    }
    return creation
  }
}
