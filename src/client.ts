import { createElement as h, useSyncExternalStore, type ComponentType } from 'react'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { descriptors, PACKAGE, SERVICE } from '../lib/contract.js'
import { openRemote, routeNewSession, type UiWorkspace } from './new-session'
import { RemoteSettings } from './settings'
import type { Remote } from './remote'
import { ViewStore, pendingCount, RemoteFailure, unwrap } from './view-store'

export const inject = ['slots', 'remote']
const label = '连接另一台电脑'
const entry = 'tokenworks-remote-controller'
type Entry = { name: string; id?: string; label?: string }
type Context = {
  remote: { $mount(contribution: TypertRemoteContribution): Promise<() => Promise<void>>; [SERVICE]: Remote }
  slots: {
    inject(name: string, mount: () => void): void
    register<Props extends object>(entry: Entry, render: ComponentType<Props>): void
    entries(name: string): unknown[]
  }
  get(name: string): unknown
  inject(names: string[], mount: (scope: Context) => void | (() => void)): void
  effect(mount: () => () => void | Promise<void>, name: string): void
}

export async function apply(ctx: Context) {
  const unmount = await ctx.remote.$mount({ package: PACKAGE, descriptors })
  ctx.effect(() => unmount, 'tokenworks-remote-controller: Typert')
  ctx.inject([`remote.${SERVICE}`, 'slots'], scope => {
    const remote = scope.remote[SERVICE]
    const store = new ViewStore(remote)
    const begin = () => (scope.get('layout') as { beginNavigation?(): AbortSignal } | undefined)?.beginNavigation?.()
    const open = async (connection: string, id: string, close: () => void) => {
      const ui = scope.get('uiWorkspace') as UiWorkspace | undefined
      if (!ui) throw new RemoteFailure('navigation-unavailable')
      const link = store.signalFor(connection)
      if (!link || link.aborted) throw new RemoteFailure('not-connected')
      const navigation = begin()
      const { sessionId } = await unwrap(remote.openSession(connection, id))
      if (navigation?.aborted || link.aborted) return
      const signal = navigation && AbortSignal.any ? AbortSignal.any([navigation, link]) : navigation ?? link
      await openRemote(ui, sessionId, signal)
      if (!link.aborted) close()
    }
    scope.slots.inject('settings.section', () => scope.slots.register({ name: 'settings.section', id: entry, label },
      ({ close }: { close: () => void }) => h(RemoteSettings, { store, open: (connection, id) => open(connection, id, close) })))
    scope.slots.inject('settings.section.icon', () => scope.slots.register({ name: 'settings.section.icon', id: entry }, function Indicator() {
      const { view, failure } = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const count = view && !failure ? pendingCount(view) : 0
      return count ? h('strong', { 'aria-label': `${count} 项待处理` }, count) : h('svg', { viewBox: '0 0 20 20', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'aria-hidden': true },
        h('rect', { x: 2, y: 3, width: 16, height: 11, rx: 2 }), h('path', { d: 'M10 14v3M6 17h8M6 8h8m-3-3 3 3-3 3' }))
    }))
    // DSH 0.3 desktop declares a single optional seat above the settings launcher. Never replace another provider.
    scope.slots.inject('settings.notice', () => {
      if (scope.slots.entries('settings.notice').length) return
      return scope.slots.register({ name: 'settings.notice' }, function Status({ openSettings }: { openSettings: (id: string) => void }) {
        const { view, failure } = useSyncExternalStore(store.subscribe, store.getSnapshot)
        if (!view?.connections.length) return null
        const count = pendingCount(view)
        const online = view.connections.filter(c => c.phase === 'connected')
        const target = view.connections.length === 1 ? view.connections[0].hostName : `${online.length}/${view.connections.length} 台已连接`
        const attention = failure ? '状态更新失败' : count ? `${count} 项待处理` : online.length ? '远程连接' : '未连接'
        return h('button', { type: 'button', onClick: () => openSettings(entry), title: `${target} · ${attention}`,
          style: { display: 'block', maxWidth: '100%', textOverflow: 'ellipsis', whiteSpace: 'nowrap', overflow: 'hidden', color: 'inherit', font: 'inherit', cursor: 'pointer', padding: '6px 8px', border: 0, background: 'transparent' } },
        h('span', { role: 'status', 'aria-atomic': true }, `${attention} · ${target}`))
      })
    })
    scope.inject(['uiWorkspace'], () => {
      const ui = scope.get('uiWorkspace') as UiWorkspace | undefined
      if (!ui || typeof ui.openWorkspace !== 'function') return
      return routeNewSession(ui, request => remote.startSession(request), begin, store.isLocal, store.connectionSignal)
    })
    return store.dispose
  })
}
