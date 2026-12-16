import { realpathSync } from 'node:fs'
import { opendir, realpath } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { registeredWorkspaces } from './inbound-guard.js'
import { withWorkspaceLock } from './mirror-workspaces.js'

const CODE = 'session/remote-create-failed'
const REFUSAL = '这是远程电脑的工作区，会话只能在目标电脑上新建（分叉、恢复等操作暂不支持）。'
const fail = message => new RemoteError(CODE, message, {})
const cleanupError = code => Object.assign(new Error(code), { code })

// 插件启动时镜像目录可能还未创建；仍要识别上级目录中的符号链接和系统路径别名。
function canonical(path, paths) {
  try { return realpathSync.native(path) } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    const parent = paths.dirname(path)
    return parent === path ? path : paths.join(canonical(parent, paths), paths.basename(path))
  }
}

function mirrorPaths(directory, platform) {
  const paths = platform === 'win32' ? win32 : posix
  const root = paths.resolve(directory)
  const realRoot = platform === process.platform ? canonical(root, paths) : root
  const inside = (base, path) => {
    const relative = paths.relative(base, path)
    return relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)
  }
  // DSH 的 registry.path 已经 realpath，列表热路径不应逐行访问磁盘。原始 cwd 则还要检查别名。
  const ownsPath = path => typeof path === 'string' && paths.isAbsolute(path) &&
    (inside(root, path) || (root !== realRoot && inside(realRoot, path)))
  const ownsCwd = path => ownsPath(path) || (typeof path === 'string' && paths.isAbsolute(path) &&
    platform === process.platform && inside(realRoot, canonical(path, paths)))
  // 新旧命名空间的镜像都按同一规则生成一级占位目录。不能让清理动作以根目录或任意子目录为目标。
  const placeholder = path => ownsPath(path) && inside(realRoot, path) &&
    /^remote-[A-Za-z0-9_-]{12}-[A-Za-z0-9._-]{1,24}$/.test(paths.relative(realRoot, path))
  return { ownsPath, ownsCwd, placeholder }
}

/** 活跃路由由各账号、主机命名空间下的精确映射决定；离线记录与旧版目录仍受路径保护。 */
export function createRemoteWorkspaces({ getMirrors, root, registry, sessions, platform = process.platform }) {
  const { ownsPath, ownsCwd, placeholder } = mirrorPaths(root, platform)
  const owned = new Set()
  const target = id => {
    for (const mirror of getMirrors()) {
      if (mirror.stopped) continue
      const remoteId = mirror.remoteWorkspaceOf(id)
      if (remoteId !== undefined) return { mirror, remoteId }
    }
  }
  const remote = workspace => ownsPath(workspace.path) || target(workspace.id) !== undefined
  const resolve = async ({ workspaceId, cwd } = {}) => {
    const store = registry()
    const workspace = workspaceId !== undefined ? store?.get(workspaceId) : cwd !== undefined ? await store?.resolveByPath(cwd) : undefined
    return workspace && remote(workspace) ? workspace : undefined
  }
  const inactive = workspace => placeholder(workspace.path) && !target(workspace.id)
  const requireEmpty = (store, id) => {
    const workspace = store?.get(id)
    if (!workspace || !inactive(workspace)) throw cleanupError('workspace-not-inactive')
    if (workspace.sessionIds?.length !== 0 || sessions()?.list?.().some(session => session.header?.cwd === workspace.path)) {
      throw cleanupError('workspace-not-empty')
    }
    return workspace
  }
  return {
    resolve,
    ownsPath,
    track(id, active) {
      if (active) owned.add(id)
      else owned.delete(id)
    },
    ownsSession(id) {
      if (typeof id !== 'string' || !id) return false
      return owned.has(id) || ownsPath(sessions()?.get(id)?.header?.cwd)
    },
    routes() {
      const routes = { local: [], remote: [] }
      for (const workspace of registeredWorkspaces(registry())) routes[remote(workspace) ? 'remote' : 'local'].push(workspace.id)
      return routes
    },
    listInactive() {
      return registeredWorkspaces(registry()).filter(inactive).map(({ id, title }) => ({ id, title }))
    },
    // 只删除 DSH 注册项，绝不 unlink/rm 目录或文件。异步检查后重新核对归属，避免删除刚刚重连的工作区。
    async clean(id) {
      const { path } = requireEmpty(registry(), id)
      let entry
      try {
        if (await realpath(path) !== path) throw cleanupError('workspace-clean-failed')
        const directory = await opendir(path)
        try { entry = await directory.read() } finally { await directory.close() }
      } catch (error) {
        if (error.code !== 'ENOENT') throw cleanupError('workspace-clean-failed')
      }
      if (entry) throw cleanupError('workspace-not-empty')
      await withWorkspaceLock(path, async () => {
        const store = registry()
        if (requireEmpty(store, id).path !== path) throw cleanupError('workspace-not-inactive')
        try {
          if (await store.delete(id)) return
        } catch { throw cleanupError('workspace-clean-failed') }
        throw cleanupError('workspace-clean-failed')
      })
    },
    async start({ workspaceId } = {}) {
      const workspace = await resolve({ workspaceId })
      if (!workspace) return { remote: false }
      const route = target(workspace.id)
      if (!route) throw fail('这是远程电脑的工作区，当前没有连接这台电脑，不能新建会话')
      try {
        const created = await route.mirror.createBlankSession(route.remoteId)
        return { remote: true, sessionId: created.sessionId }
      } catch { throw fail('目标电脑未能确认新会话，请在会话列表中检查后再试。') }
    },
    vetoSession(session) {
      if (!session || owned.has(session.id)) return
      if (ownsCwd(session.header?.cwd)) throw fail(REFUSAL)
    },
    veto(agent) {
      if (!agent || (owned.has(agent.session?.id) && agent.id === agent.session.id && agent.remoteMirror === true)) return
      if (ownsCwd(agent.session?.header?.cwd)) throw fail(REFUSAL)
    },
  }
}
