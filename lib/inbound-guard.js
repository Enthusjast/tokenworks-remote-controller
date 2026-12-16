import { AsyncLocalStorage } from 'node:async_hooks'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

const notFound = () => new RemoteError('session/not-found', 'Session not found', {})
const remoteCreate = () => new RemoteError('session/remote-create-failed', '这是远程电脑的工作区，会话只能在目标电脑上新建。', {})

// principalOf 将进程内调用也视作 owner；被控桥接恰好走进程内调用，故只能信任明确的网关身份。
export const isGatewayOwner = invocation => invocation?.peer?.principal?.kind === 'owner'

// Cordis 每次读方法都会创建新代理。按自有描述符认领包装，热重载时跳过已经卸载的旧层。
const layer = Symbol.for('tokenworks-remote-controller.inbound')
function install(service, method, intercept) {
  const original = service?.[method]
  if (typeof original !== 'function') throw new Error(`Required DSH method unavailable: ${method}`)
  const previous = Object.getOwnPropertyDescriptor(service, method)
  const state = { active: true, previous }
  const guarded = function (...args) {
    if (!state.active) return original.apply(this, args)
    return intercept(original, this, args, isGatewayOwner(this?.ctx?.invocation))
  }
  Object.defineProperty(guarded, layer, { value: state })
  Object.defineProperty(service, method, {
    value: guarded, configurable: previous?.configurable ?? true,
    writable: previous?.writable ?? true, enumerable: previous?.enumerable ?? false,
  })
  return () => {
    state.active = false
    if (Object.getOwnPropertyDescriptor(service, method)?.value !== guarded) return
    let restore = previous
    while (restore?.value?.[layer]?.active === false) restore = restore.value[layer].previous
    if (restore) Object.defineProperty(service, method, restore)
    else delete service[method]
  }
}

/** 插件自己的注册信息读取不经过为入站桥接安装的过滤层，支持延迟注入和重新挂载。 */
export function registeredWorkspaces(registry) {
  return ownerFeed.run(true, () => registry?.list?.() ?? [])
}

// 两个支持版本的 list 返回完整 items；search 只提供截断前的 hasMore，不提供翻页游标。
// 不能据此反复重试同一个搜索。若适配层明确返回 nextCursor，则补齐被过滤的页并原样传递取消信号。
async function visiblePage(original, receiver, args, visible) {
  const [request, signal] = args
  let page = await original.apply(receiver, args)
  const items = page.items.filter(visible)
  if (page.nextCursor == null && !('total' in page)) return { ...page, items }
  const limit = request?.limit ?? page.items.length
  const seen = new Set([request?.cursor])
  while ((!items.length || items.length < limit) && page.nextCursor != null) {
    signal?.throwIfAborted()
    const cursor = page.nextCursor
    if (seen.has(cursor)) throw new RemoteError('session/invalid-cursor', 'Session cursor did not advance', {})
    seen.add(cursor)
    const next = { ...request, cursor }
    if (request?.limit !== undefined) next.limit = limit - items.length
    page = await original.call(receiver, next, signal)
    for (const item of page.items) if (visible(item)) items.push(item)
  }
  const result = { ...page, items }
  if ('total' in result) {
    // 只在覆盖全部查询结果时知道精确总数；不能把含隐藏行的原始总数透出去。
    if (request?.cursor == null && page.nextCursor == null && !page.hasMore) result.total = items.length
    else delete result.total
  }
  return result
}

async function* visibleControl(stream, local) {
  for await (const frame of stream) {
    if (frame.type === 'baseline') {
      const projections = Object.fromEntries(Object.entries(frame.value.projections).filter(([id]) => local(id)))
      yield { ...frame, value: { ...frame.value, projections } }
    } else if (frame.type === 'projection' && local(frame.sessionId)) yield frame
  }
}

// WorkspaceFeed 用构造时的 ctx 拉取基线，丢失了网关的 invocation。仅在 owner 流读取期间
// 允许它读取完整注册表；不能用进程级开关，否则并发的被控桥接也会读到镜像。
const ownerFeed = new AsyncLocalStorage()
async function* ownerWorkspaces(stream) {
  const iterator = stream[Symbol.asyncIterator]()
  try {
    while (true) {
      const next = await ownerFeed.run(true, () => iterator.next())
      if (next.done) return
      yield next.value
    }
  } finally { await iterator.return?.() }
}

async function* visibleWorkspaces(stream, local, isRemotePath) {
  const delivered = new Set()
  const project = workspace => {
    delivered.add(workspace.workspaceId)
    return { ...workspace, sessionIds: workspace.sessionIds.filter(local) }
  }
  for await (const frame of stream) {
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        delivered.clear()
        const { items, archivedSessionIds, pinnedSessionIds } = frame.value
        yield { type: frame.type, value: {
          items: items.filter(workspace => !isRemotePath(workspace.path)).map(project),
          archivedSessionIds: archivedSessionIds.filter(local), pinnedSessionIds: pinnedSessionIds.filter(local),
        } }
        break
      }
      case 'upsert':
        if (!isRemotePath(frame.workspace.path)) yield { type: 'upsert', workspace: project(frame.workspace) }
        break
      case 'order': yield { type: 'order', workspaceIds: frame.workspaceIds.filter(id => delivered.has(id)) }; break
      case 'remove': if (delivered.delete(frame.workspaceId)) yield frame; break
      case 'pinned': yield { type: 'pinned', pinnedSessionIds: frame.pinnedSessionIds.filter(local) }; break
      case 'archived': yield { type: 'archived', archivedSessionIds: frame.archivedSessionIds.filter(local) }; break
    }
  }
}

/** 两条 DSH 版本线共有的会话入口。保留同步方法和流方法的原调用约定。 */
const workspaceMethods = [
  'create', 'rename', 'delete', 'insertBefore', 'insertSessionBefore', 'archiveSession', 'unarchiveSession',
  'archiveAllSessions', 'pinSession', 'unpinSession',
]
const sessionMethods = [
  'projections', 'observeProjections', 'page', 'events', 'follow', 'observeEvent', 'state', 'observeState', 'wait',
  'prompt', 'cancel', 'updateQueue', 'selectModel', 'attachment', 'rename', 'fork', 'resolveAgent',
]

export function guardInbound({ sessionController, workspaceRegistry, workspaceController, isRemoteSession, isRemoteCreate, isRemotePath, onReady = undefined, onOpen = undefined }) {
  const local = id => !isRemoteSession(id)
  const visible = item => local(item.sessionId) && !isRemotePath(item.cwd) && (item.parentSessionId === undefined || local(item.parentSessionId))
  const undo = []
  const wrap = (service, method, intercept) => undo.push(install(service, method, intercept))
  let draining
  const restore = () => { while (undo.length) undo.pop()() }
  const dispose = () => {
    if (!undo.length || draining) return draining
    // Keep the filtering layer until the last native session has left the registry.
    const pending = onReady?.(false)
    if (pending?.then) return draining = pending.finally(restore)
    restore()
  }
  try {
    for (const method of ['list', 'search']) wrap(sessionController, method, (original, receiver, args, owner) =>
      owner ? original.apply(receiver, args) : visiblePage(original, receiver, args, visible))
    for (const method of sessionMethods) wrap(sessionController, method, (original, receiver, args, owner) => {
      const request = args[0]
      const address = request?.address
      const id = method === 'resolveAgent' ? request : request?.sessionId ?? address?.sessionId
      if (owner) {
        if (method === 'follow' && request.activate && id !== undefined) onOpen?.(id)
      } else if (isRemoteSession(id) || (address && (isRemoteSession(address.parentSessionId) || isRemoteSession(address.childSessionId)))) {
        throw notFound()
      }
      return original.apply(receiver, args)
    })
    wrap(sessionController, 'control', (original, receiver, args, owner) => {
      const stream = original.apply(receiver, args)
      return owner ? stream : visibleControl(stream, local)
    })
    // 即使是 owner 的本地快速路径也不能复用镜像空白会话；只允许通过插件端点在目标电脑上创建。
    wrap(sessionController, 'create', async (original, receiver, args) => {
      const request = args[0]
      if (isRemoteSession(request?.sessionId) || isRemotePath(request?.cwd) || await isRemoteCreate(request)) throw remoteCreate()
      return original.apply(receiver, args)
    })
    wrap(workspaceRegistry, 'list', (original, receiver, args, owner) => {
      const workspaces = original.apply(receiver, args)
      return owner || ownerFeed.getStore() ? workspaces : workspaces.filter(workspace => !isRemotePath(workspace.path))
    })
    const remoteWorkspace = id => id !== undefined && isRemotePath(workspaceRegistry.get(id)?.path)
    for (const method of workspaceMethods) {
      if (typeof workspaceController?.[method] !== 'function') continue // archiveAllSessions 在 0.3 才加入。
      wrap(workspaceController, method, async (original, receiver, args, owner) => {
        if (owner) return original.apply(receiver, args)
        const request = args[0]
        if (isRemoteSession(request.sessionId) || isRemoteSession(request.beforeSessionId)) throw notFound()
        if (remoteWorkspace(request.workspaceId) || remoteWorkspace(request.beforeWorkspaceId) ||
            (method === 'create' && (isRemotePath(request.path) || await isRemoteCreate({ cwd: request.path })))) {
          throw new RemoteError('workspace/not-found', 'Workspace not found', {})
        }
        const result = await original.apply(receiver, args)
        // 原生排序、置顶和归档接口返回全局集合，即使本次操作的目标只是一个本地条目。
        if (result.workspaceIds) return { ...result, workspaceIds: result.workspaceIds.filter(id => !remoteWorkspace(id)) }
        if (result.pinnedSessionIds) return { ...result, pinnedSessionIds: result.pinnedSessionIds.filter(local) }
        if (result.archivedSessionIds) return { ...result, archivedSessionIds: result.archivedSessionIds.filter(local) }
        return result
      })
    }
    wrap(workspaceController, 'follow', (original, receiver, args, owner) => {
      const stream = original.apply(receiver, args)
      return owner ? ownerWorkspaces(stream) : visibleWorkspaces(stream, local, isRemotePath)
    })
  } catch (error) {
    if (undo.length) dispose()
    else onReady?.(false)
    if (!onReady) throw error
    return dispose
  }
  onReady?.(true)
  return dispose
}
