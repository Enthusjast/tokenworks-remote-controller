import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MirrorHost } from '../lib/mirror-host.js'
import { createRemoteWorkspaces } from '../lib/remote-workspaces.js'
import { scheduler } from '../lib/runtime.js'

/** Only the filesystem workspace registry and remote peer are test boundaries. */
export async function nativeRuntime() {
  const legacy = process.env.TOKENWORKS_DSH_VERSION === '0.2.2-rc.5'
  const { SessionStore } = legacy ? await import('@deepseek-ai/dsh-session') : await import('@deepseek-ai/dsh-session-store')
  const ctx = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'twrc-native-'))
  if (!legacy) await ctx.plugin((await import('@deepseek-ai/dsh-session-data')).SessionDataService).inertia
  for (const service of [SessionStore, SessionProjectionRegistry, AgentRegistry]) await ctx.plugin(service).inertia
  const records = new Map()
  const registry = {
    get(id) { return records.get(id) },
    list() { return [...records.values()] },
    async create(path, title) {
      const existing = this.list().find(workspace => workspace.path === path)
      if (existing) return existing
      const id = `workspace-${records.size}`
      const workspace = { id, path, title, sessionIds: [],
        async attachSession(value) { this.sessionIds.push(value) },
        async detachSession(value) { this.sessionIds = this.sessionIds.filter(entry => value !== entry) },
        async setTitle(value) { this.title = value },
      }
      records.set(id, workspace)
      return workspace
    },
  }
  ctx.provide('workspaceRegistry', registry)
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const mirrors = new Set()
  const workspaces = createRemoteWorkspaces({ getMirrors: () => mirrors, root: directory, registry: () => registry, sessions: () => sessions })
  ctx.on('session/created', session => workspaces.vetoSession(session))
  ctx.on('agent/created', event => workspaces.veto(event.agent))
  const schedule = scheduler()
  const createMirror = onChange => {
    const mirror = new MirrorHost(ctx, { directory, onChange, onOwnership: workspaces.track, schedule })
    mirrors.add(mirror)
    return mirror
  }
  return { ctx, sessions, agents, createMirror, workspaces, registry, async dispose() {
    try { await Promise.all([...mirrors].map(mirror => mirror.stop())) }
    finally { await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }) }
  } }
}
