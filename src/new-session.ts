import type { Output, Result, StartSession } from './remote'

/** 只声明官方 uiWorkspace 导航对象中会用到的部分。 */
export type UiWorkspace = {
  openWorkspace(workspaceId: string, beforeOpen?: (sessionId: string) => void, options?: Record<string, unknown>): Promise<unknown>
  openSession(sessionId: string): void
  sessions?: {
    binding?(sessionId: string): unknown
    list?: { getSnapshot(): { byId?: Record<string, unknown> }; subscribe?(listener: () => void): () => void }
  }
  ctx?: { layout?: { beginNavigation?(): AbortSignal } }
  lifetime?: { signal: AbortSignal }
  notify?(notice: { kind: string; message: string }): void
}

const POLL_MS = 50
const WAIT_MS = 5_000

function refuse(uiWorkspace: UiWorkspace, message: string): never {
  uiWorkspace.notify?.({ kind: 'createFailed', message })
  throw new Error(message)
}

export type BeginNavigation = () => AbortSignal | undefined

function beginNavigation(uiWorkspace: UiWorkspace, begin?: BeginNavigation) {
  return begin ? begin() : uiWorkspace.ctx?.layout?.beginNavigation?.()
}

function known(uiWorkspace: UiWorkspace, sessionId: string): boolean {
  const sessions = uiWorkspace.sessions
  return sessions?.binding?.(sessionId) !== undefined || Boolean(sessions?.list?.getSnapshot().byId?.[sessionId])
}

/** 两版 DSH 都有 list.subscribe。兼容没有订阅能力的服务代理；中止时同步拆掉订阅与计时器。 */
function waitForSession(uiWorkspace: UiWorkspace, sessionId: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || known(uiWorkspace, sessionId)) return Promise.resolve(!signal.aborted)
  const list = uiWorkspace.sessions?.list
  return new Promise(resolve => {
    let unsubscribe: (() => void) | undefined
    let done = false
    function finish(ready: boolean) {
      if (done) return
      done = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      unsubscribe?.()
      resolve(ready)
    }
    const cancel = () => finish(false)
    const check = () => { if (known(uiWorkspace, sessionId)) finish(true) }
    const timeout = setTimeout(cancel, WAIT_MS)
    signal.addEventListener('abort', cancel, { once: true })
    if (list?.subscribe) {
      unsubscribe = list.subscribe(check)
      if (done) unsubscribe()
      else check()
    } else {
      const timer = setInterval(check, POLL_MS)
      unsubscribe = () => clearInterval(timer)
    }
  })
}

// 较早的桌面 WebView 尚未提供 AbortSignal.any。回退路径在操作结束时主动解除监听。
function navigationSignal(...sources: Array<AbortSignal | undefined>) {
  const signals = sources.filter((source): source is AbortSignal => source !== undefined)
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any(signals) }
  const combined = new AbortController()
  const abort = () => combined.abort()
  if (signals.some(signal => signal.aborted)) abort()
  else for (const signal of signals) signal.addEventListener('abort', abort, { once: true })
  return { signal: combined.signal, dispose: () => { for (const signal of signals) signal.removeEventListener('abort', abort) } }
}

/** 已在目标电脑创建/定位会话；即使列表同步超时也不能转成本机创建。 */
export async function openRemote(uiWorkspace: UiWorkspace, sessionId: string, navigation = beginNavigation(uiWorkspace), beforeOpen?: (sessionId: string) => void) {
  const { signal, dispose } = navigationSignal(navigation, uiWorkspace.lifetime?.signal)
  try {
    const ready = await waitForSession(uiWorkspace, sessionId, signal)
    if (signal.aborted) return
    if (!ready) refuse(uiWorkspace, '远程会话已存在，但列表同步超时，没能打开。请稍后从会话列表打开。')
    try { beforeOpen?.(sessionId) } catch { /* 官方草稿初始化会自行提示，仍然打开会话。 */ }
    if (signal.aborted) return
    try { uiWorkspace.openSession(sessionId) } catch { refuse(uiWorkspace, '远程会话已存在，但没能打开。请从会话列表重试。') }
  } finally { dispose?.() }
}

const routeLayer = Symbol.for('tokenworks-remote-controller.new-session')

/** 明确本地时原样进入官方创建流程。未知、远程工作区先询问 Host，所有创建最终由 Host 守卫复核。 */
export function routeNewSession(
  uiWorkspace: UiWorkspace,
  startSession: StartSession,
  begin?: BeginNavigation,
  getLocal?: (workspaceId: string) => boolean,
  connectionSignal?: (workspaceId: string) => AbortSignal | undefined,
): () => void {
  const previous = Object.getOwnPropertyDescriptor(uiWorkspace, 'openWorkspace')
  const original = uiWorkspace.openWorkspace
  const lifetime = new AbortController()
  const routed: UiWorkspace['openWorkspace'] = async function (workspaceId, beforeOpen, options) {
    const local = () => original.call(uiWorkspace, workspaceId, beforeOpen, options)
    if (lifetime.signal.aborted || typeof workspaceId !== 'string' || !workspaceId || getLocal?.(workspaceId)) return local()
    const { signal, dispose } = navigationSignal(beginNavigation(uiWorkspace, begin), uiWorkspace.lifetime?.signal,
      lifetime.signal, connectionSignal?.(workspaceId))
    try {
      if (signal.aborted) return
      let result: Result<Output<'startSession'>>
      try { result = await startSession({ workspaceId }) } catch {
        // 插件端点不可用时，官方本地创建仍受 Host 的 create 和两道生命周期守卫保护。
        if (!signal.aborted) return local()
        return
      }
      if (signal.aborted) return
      if (!result.ok) refuse(uiWorkspace, result.error.message ?? result.error.code ?? '远程会话新建失败')
      if (result.value.remote === false) return local()
      if (!result.value.sessionId) refuse(uiWorkspace, '目标电脑未返回新会话标识，请检查会话列表。')
      await openRemote(uiWorkspace, result.value.sessionId, signal, beforeOpen)
    } finally { dispose?.() }
  }
  Object.defineProperty(routed, routeLayer, { value: { signal: lifetime.signal, previous } })
  Object.defineProperty(uiWorkspace, 'openWorkspace', {
    value: routed, configurable: previous?.configurable ?? true,
    writable: previous?.writable ?? true, enumerable: previous?.enumerable ?? false,
  })
  return () => {
    lifetime.abort()
    // Cordis 服务代理每次读函数都返回新的包装，按描述符判断所有权，避免覆盖后装的插件。
    if (Object.getOwnPropertyDescriptor(uiWorkspace, 'openWorkspace')?.value !== routed) return
    let restore = previous
    while (restore?.value?.[routeLayer]?.signal.aborted) restore = restore.value[routeLayer].previous
    if (restore) Object.defineProperty(uiWorkspace, 'openWorkspace', restore)
    else Reflect.deleteProperty(uiWorkspace, 'openWorkspace')
  }
}
