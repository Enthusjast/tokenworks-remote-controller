import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRemoteWorkspaces } from '../lib/remote-workspaces.js'

const root = '/data/mirror'
const remote = { id: 'w-remote', path: `${root}/remote-abcdefgh1234-workspace-w1`, title: '实验室电脑-论文', sessionIds: [] }
const local = { id: 'w-local', path: '/home/user/project', title: '项目' }

function registry(workspaces = [remote, local]) {
  return {
    get: id => workspaces.find(workspace => workspace.id === id),
    list: () => [...workspaces],
    async delete(id) {
      const index = workspaces.findIndex(workspace => workspace.id === id)
      if (index < 0) return false
      workspaces.splice(index, 1)
      return true
    },
    resolveByPath: async path => workspaces.find(workspace => workspace.path === path),
  }
}

function mirror({ remoteWorkspaceId = 'w1', stopped = false, knows = true, blank = async () => ({ sessionId: 'mirror-blank' }) } = {}) {
  const calls = []
  return {
    calls,
    stopped,
    remoteWorkspaceOf: id => (knows && id === remote.id ? remoteWorkspaceId : undefined),
    async createBlankSession(id) { calls.push(['blank', id]); return blank(id) },
  }
}

const sessions = new Map([['session-1', { header: { cwd: remote.path } }], ['session-2', { header: { cwd: local.path } }]])
const guardWith = (getMirror, store = registry()) => createRemoteWorkspaces({ getMirrors: () => [getMirror()].filter(Boolean), root, registry: () => store, sessions: () => sessions })
const remoteCreateFailure = pattern => error => error.code === 'session/remote-create-failed' && pattern.test(error.message)

test('a local session in a remote workspace is refused; mirror sessions and local workspaces pass', () => {
  const guard = guardWith(() => undefined)
  assert.throws(() => guard.vetoSession({ id: 'session-1', header: { cwd: remote.path } }), remoteCreateFailure(/只能在目标电脑上新建/))
  const session = { id: 'remote-abc-s_1', header: { cwd: remote.path } }
  assert.throws(() => guard.vetoSession(session), remoteCreateFailure(/只能在目标电脑上新建/))
  guard.track(session.id, true)
  assert.equal(guard.ownsSession(session.id), true)
  assert.doesNotThrow(() => guard.vetoSession(session))
  guard.track(session.id, false)
  assert.equal(guard.ownsSession(session.id), false)
  assert.throws(() => guard.vetoSession(session), remoteCreateFailure(/只能在目标电脑上新建/))
  assert.doesNotThrow(() => guard.vetoSession({ id: 'session-1', header: { cwd: local.path } }))
  assert.doesNotThrow(() => guard.vetoSession({ id: 'session-1', header: {} }))
  assert.doesNotThrow(() => guard.vetoSession(undefined))
  assert.doesNotThrow(() => guard.vetoSession({ id: 'session-1', header: { cwd: `${root}/../elsewhere` } }))
})

test('a session is recognised by the workspace it lives in', async () => {
  const guard = guardWith(() => undefined)
  assert.equal(guard.ownsSession('session-1'), true)
  assert.equal(guard.ownsSession('session-2'), false)
  assert.equal(guard.ownsSession('missing'), false)
  assert.equal(guard.ownsSession(undefined), false)
  assert.equal(guard.ownsPath(remote.path), true)
  assert.equal(guard.ownsPath(local.path), false)
  assert.equal(Boolean(await guard.resolve({ workspaceId: 'w-remote' })), true)
  assert.equal(Boolean(await guard.resolve({ workspaceId: 'w-local' })), false)
})

test('the official new-session button in a remote workspace creates a blank session on the target computer', async () => {
  const target = mirror()
  const guard = guardWith(() => target)
  assert.deepEqual(await guard.start({ workspaceId: 'w-remote' }), { remote: true, sessionId: 'mirror-blank' })
  assert.deepEqual(target.calls, [['blank', 'w1']], 'the target workspace is used and no first message is sent')
})

test('the official new-session button leaves a workspace that is not remote to the official behaviour', async () => {
  const target = mirror()
  const guard = guardWith(() => target)
  assert.deepEqual(await guard.start({ workspaceId: 'w-local' }), { remote: false })
  assert.deepEqual(await guard.start({ workspaceId: 'missing' }), { remote: false })
  assert.deepEqual(await guard.start({}), { remote: false })
  assert.deepEqual(target.calls, [])
})

test('the official new-session button never creates on the desktop without a live connection', async () => {
  for (const current of [undefined, mirror({ stopped: true }), mirror({ knows: false })]) {
    const guard = guardWith(() => current)
    await assert.rejects(guard.start({ workspaceId: 'w-remote' }), remoteCreateFailure(/不能新建会话/))
  }
})

test('a failure on the target computer while routing the new-session button is reported', async () => {
  const guard = guardWith(() => mirror({ blank: async () => { throw new Error('the target computer did not publish session s_new in time') } }))
  await assert.rejects(guard.start({ workspaceId: 'w-remote' }), error => remoteCreateFailure(/目标电脑未能确认/)(error) && !error.message.includes('s_new'))
})

test('a local agent in a remote workspace is refused; mirror agents and local workspaces pass', () => {
  const guard = guardWith(() => undefined)
  assert.throws(() => guard.veto({ session: { header: { cwd: remote.path } } }), remoteCreateFailure(/只能在目标电脑上新建/))
  const agent = { id: 'remote-1', remoteMirror: true, session: { id: 'remote-1', header: { cwd: remote.path } } }
  assert.throws(() => guard.veto(agent), remoteCreateFailure(/只能在目标电脑上新建/))
  guard.track(agent.id, true)
  assert.doesNotThrow(() => guard.veto(agent))
  assert.throws(() => guard.veto({ ...agent, id: 'other' }), remoteCreateFailure(/只能在目标电脑上新建/))
  guard.track(agent.id, false)
  assert.throws(() => guard.veto(agent), remoteCreateFailure(/只能在目标电脑上新建/))
  assert.doesNotThrow(() => guard.veto({ session: { header: { cwd: local.path } } }))
  assert.doesNotThrow(() => guard.veto(undefined))
})

test('two host namespaces may use the same remote workspace id; offline namespaces are never routed to the other host', async () => {
  const second = { ...remote, id: 'second', path: `${root}/remote-xyz123456789-workspace-w1` }
  const firstHost = mirror()
  const otherHost = mirror({ blank: async () => ({ sessionId: 'second-session' }) })
  otherHost.remoteWorkspaceOf = id => id === second.id ? 'w1' : undefined
  const hosts = new Set([firstHost, otherHost])
  const guard = createRemoteWorkspaces({ getMirrors: () => hosts, root, registry: () => registry([remote, local, second]), sessions: () => sessions })
  assert.deepEqual(guard.routes(), { local: [local.id], remote: [remote.id, second.id] })
  assert.deepEqual(guard.listInactive(), [])
  assert.deepEqual(await guard.start({ workspaceId: second.id }), { remote: true, sessionId: 'second-session' })
  assert.deepEqual(firstHost.calls, [])
  assert.deepEqual(otherHost.calls, [['blank', 'w1']])
  hosts.delete(firstHost)
  assert.deepEqual(guard.listInactive(), [{ id: remote.id, title: remote.title }])
  await assert.rejects(guard.start({ workspaceId: remote.id }), remoteCreateFailure(/没有连接/))
  hosts.add(firstHost)
  assert.deepEqual(await guard.start({ workspaceId: remote.id }), { remote: true, sessionId: 'mirror-blank' })
})

test('normalized directory boundaries use platform separators and Windows case folding', () => {
  const make = (root, platform) => createRemoteWorkspaces({ getMirrors: () => [], root, platform, registry, sessions: () => sessions })
  const windows = make('C:\\Data\\Mirror', 'win32')
  assert.equal(windows.ownsPath('c:/data/MIRROR/host/../..hidden'), true)
  assert.equal(windows.ownsPath('D:\\Data\\Mirror\\host'), false)
  assert.equal(windows.ownsPath('C:\\Data\\Mirror-old\\host'), false)
  assert.equal(windows.ownsPath('C:\\Data\\Mirror\\..\\other'), false)
  for (const platform of ['linux', 'darwin']) {
    const guard = make(root, platform)
    assert.equal(guard.ownsPath(`${root}/host/..`), true)
    assert.equal(guard.ownsPath(`${root}/..hidden`), true)
    assert.equal(guard.ownsPath(`${root}-old`), false)
    assert.equal(guard.ownsPath(`${root}/../old`), false)
    assert.equal(guard.ownsPath('mirror/relative'), false)
  }
})

async function temporary(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'tw-workspaces-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  return base
}

test('an initially absent root under an alias and an alias into a workspace are both protected', async t => {
  const base = await temporary(t)
  const alias = join(base, 'alias')
  const real = join(base, 'real')
  await mkdir(real)
  await symlink(real, alias, 'junction')
  const guard = createRemoteWorkspaces({ getMirrors: () => [], root: join(alias, 'mirror'), registry, sessions: () => sessions })
  const path = join(real, 'mirror', 'host')
  await mkdir(path, { recursive: true })
  assert.equal(guard.ownsPath(path), true)
  const cwd = join(base, 'shortcut')
  await symlink(path, cwd, 'junction')
  assert.throws(() => guard.vetoSession({ id: 'local', header: { cwd } }), remoteCreateFailure(/只能在目标电脑/))
  assert.throws(() => guard.veto({ session: { header: { cwd } } }), remoteCreateFailure(/只能在目标电脑/))
})

test('only explicit inactive empty placeholder registrations are removed; user files and directories survive', async t => {
  const root = await temporary(t)
  const dir = join(root, 'remote-abcdefgh1234-workspace-w1')
  await mkdir(dir)
  const entry = { ...remote, path: dir }
  const store = registry([local, entry, { ...entry, id: 'other', path: join(root, 'user-folder') }])
  const hosts = [mirror()]
  const live = []
  const guard = createRemoteWorkspaces({ getMirrors: () => hosts, root, registry: () => store, sessions: () => ({ list: () => live }) })
  for (const id of [local.id, 'other', 'missing', entry.id]) await assert.rejects(guard.clean(id), { code: 'workspace-not-inactive' })
  hosts.pop()
  entry.sessionIds = ['archived']
  await assert.rejects(guard.clean(entry.id), { code: 'workspace-not-empty' })
  entry.sessionIds = []
  live.push({ header: { cwd: dir } })
  await assert.rejects(guard.clean(entry.id), { code: 'workspace-not-empty' })
  live.pop()
  const file = join(dir, '.keep')
  await writeFile(file, 'keep')
  await assert.rejects(guard.clean(entry.id), { code: 'workspace-not-empty' })
  assert.equal(await readFile(file, 'utf8'), 'keep')
  await rm(file)
  const pending = guard.clean(entry.id)
  hosts.push(mirror())
  await assert.rejects(pending, { code: 'workspace-not-inactive' })
  hosts.pop()
  await guard.clean(entry.id)
  assert.equal(store.get(entry.id), undefined)
  assert.equal(await realpath(dir), dir)
  assert.equal(store.get(local.id), local)
})
