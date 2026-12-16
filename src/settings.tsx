import React, { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { Confirm, Remaining, message, timestamp, useAction } from './feedback'
import { Interactions } from './interactions'
import type { Connection, Output, View } from './remote'
import { Sessions } from './sessions'
import { pendingCount, unwrap, type ViewStore } from './view-store'
import styles from './settings.css'

type Props = { store: ViewStore; open: (connection: string, id: string) => Promise<void> }
type Page = Props & { view: View }
const phases: Record<View['phase'], string> = {
  idle: '未连接', discovering: '查找中', connecting: '正在连接', pairing: '等待确认', connected: '已连接',
  reconnecting: '正在恢复', offline: '目标离线', failed: '连接失败', revoked: '信任已撤销',
}
const sync: Record<Connection['mirror']['state'], string> = {
  syncing: '正在同步', ready: '同步正常', partial: '部分同步失败', failed: '会话不可用', paused: '已暂停同步', disabled: '会话镜像未开启',
}
const syncStages: Record<string, string> = {
  'workspaces.list': '读取工作区', 'workspace.register': '注册本机工作区', 'workspace.attach': '关联本机会话',
  'sessions.watch': '订阅会话列表', 'sessions.list': '读取会话列表', 'sessions.open': '打开远程会话', 'sessions.page': '读取历史',
  'session.publish': '注册本机会话', 'session.replay': '重放会话记录', 'session.summary': '更新会话摘要',
  'approvals.watch': '订阅审批', 'questions.watch': '订阅提问', unsubscribe: '取消订阅',
}
function Problem({ problem }: { problem: NonNullable<View['problem']> }) {
  return <div className="twrc-warning" role="alert">
    <p>{message(problem.code)} {problem.retryAfterMs && `建议 ${Math.ceil(problem.retryAfterMs / 1000)} 秒后重试。`}</p>
    <details><summary>错误详情</summary><p>{problem.stage} · {problem.code}{problem.status && ` · HTTP ${problem.status}`}</p>
      {problem.detail && <p>{problem.detail}</p>}
    </details>
  </div>
}

function Account({ store, view }: Pick<Page, 'store' | 'view'>) {
  const { remote } = store
  const { account, loginAttempt: attempt, scope, loginProblem } = view
  const { busy, run, notice } = useAction(store)
  const [callback, setCallback] = useState('')
  const [invalid, setInvalid] = useState(false)
  const id = useId()
  const reset = loginProblem && ['login-record-invalid', 'login-record-mismatch', 'login-cleanup-failed'].includes(loginProblem)
  useEffect(() => { setCallback(''); setInvalid(false) }, [attempt?.expiresAt])
  return <section>
    <h3>学校账号</h3>
    {loginProblem && <p className="twrc-warning" role="alert">{message(loginProblem)}</p>}
    <div className="twrc-row">
      <div className="twrc-grow">
        <strong>{account.signedIn ? account.name : attempt ? '等待浏览器登录' : '未登录'}</strong>
        {!account.signedIn && !attempt && <p className="twrc-muted">登录后可发现使用同一账号的电脑。目标电脑需开启远程控制。</p>}
        {attempt && <p><Remaining until={attempt.expiresAt} /></p>}
      </div>
      {!view.development && <div className="twrc-actions">
        {reset ? <Confirm busy={busy} label="重置登录记录" description="仅清除本机保存的学校登录记录，保留设备配对。" action={() => void run(() => unwrap(remote.resetLogin(scope)))} />
          : account.signedIn ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => unwrap(remote.signOut(scope)))}>退出登录</Button>
            : !attempt ? <Button size="sm" variant="primary" disabled={busy || Boolean(view.invalidField)} onClick={() => void run(() => unwrap(remote.signIn()))}>登录学校账号</Button>
              : <><Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => unwrap(remote.reopenLogin(scope)))}>重开浏览器</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => unwrap(remote.cancelLogin(scope)))}>取消登录</Button></>}
      </div>}
    </div>
    {attempt?.mode === 'manual' && <form onSubmit={event => {
      event.preventDefault()
      void run(async () => { await unwrap(remote.complete(scope, callback.trim())); setCallback('') })
    }}>
      <label htmlFor={id}>登录回调链接</label>
      <p className="twrc-muted" id={`${id}-help`}>在浏览器完成登录后，复制地址栏里的完整回调链接并粘贴到这里。链接仅限本次使用，请勿分享。</p>
      <div className="twrc-form">
        <Input id={id} type="url" autoComplete="off" spellCheck={false} value={callback} aria-invalid={invalid} aria-describedby={`${id}-help`}
          onChange={event => { setCallback(event.target.value); if (invalid) setInvalid(!event.target.validity.valid) }} onInvalid={() => setInvalid(true)}
          placeholder="https://…/oauth/callback?…" required maxLength={4096} disabled={busy} />
        <Button type="submit" variant="primary" size="sm" disabled={busy}>完成登录</Button>
      </div>
      {invalid && <p className="twrc-warning" role="alert">请输入完整的回调网址。</p>}
    </form>}
    {attempt?.mode === 'loopback' && <p>在系统浏览器完成学校认证后，页面会自动更新。</p>}
    {notice}
  </section>
}

function Target({ view, store, open, link }: Page & { link: Connection }) {
  const { run, busy, notice } = useAction(store)
  const { remote } = store
  const host = view.hosts.find(host => host.id === link.hostId)
  const { phase, mirror, hostId } = link
  const connected = phase === 'connected'
  const impaired = ['partial', 'failed'].includes(mirror.state)
  const retry = ['offline', 'failed', 'reconnecting'].includes(phase)
  return <article className="twrc-card">
    <div className="twrc-row">
      <h4><bdi>{link.hostName}</bdi> <Tag tone={connected && !impaired ? 'success' : impaired || phase === 'revoked' || phase === 'failed' ? 'danger' : 'neutral'}>{phases[phase]}</Tag></h4>
      <div className="twrc-actions">
        {retry && host && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => unwrap(remote.connect(view.scope, hostId)))}>立即重试</Button>}
        <Button size="sm" variant="outline" disabled={busy} aria-label={`断开连接：${link.hostName}`} onClick={() => void run(() => unwrap(remote.disconnect(view.scope, hostId)))}>断开连接</Button>
      </div>
    </div>
    {link.problem && <Problem problem={link.problem} />}
    {link.pairingCode && <div className="twrc-pair" role="status">
      <p>核对目标电脑上的 6 位数字。只有两端完全相同时，才在目标电脑点「信任」。</p>
      <strong>{link.pairingCode}</strong>{link.pairingExpiresAt && <Remaining until={link.pairingExpiresAt} />}
    </div>}
    {connected && <>
      <p>{sync[mirror.state]}{mirror.state !== 'disabled' && ` · ${link.workspaces.length} 个工作区 · ${mirror.loaded}/${mirror.total} 个会话`}</p>
      {mirror.lastSyncAt && <small>最近同步 {timestamp(mirror.lastSyncAt)}</small>}
      {mirror.problem && <div className="twrc-warning" role="status">
        <p>{message(mirror.problem)}</p>
        {mirror.failures?.map(({ stage, code }) => <p key={`${stage}:${code}`}>{syncStages[stage] ?? stage}失败（{stage} · {code}）</p>)}
      </div>}
      {impaired && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => unwrap(remote.resync(link.scope)))}>重新同步</Button>}
      {mirror.state !== 'disabled' && mirror.capabilities.length > 0 && <>
        {!mirror.capabilities.includes('approvals') && <p className="twrc-warning">审批只能在目标电脑处理。</p>}
        {!mirror.capabilities.includes('questions') && <p className="twrc-warning">提问只能在目标电脑处理。</p>}
        <Sessions link={link} store={store} open={open} />
      </>}
      {host && <label className="twrc-choice"><input type="checkbox" disabled={busy} checked={host.automatic}
        onChange={event => void run(() => unwrap(remote.automatic(view.scope, hostId, event.target.checked)))} />启动时自动连接此电脑（主动断开将关闭）</label>}
    </>}
    {notice}
  </article>
}

function Available({ store, view }: Pick<Page, 'store' | 'view'>) {
  const { busy, run, notice } = useAction(store)
  const { remote } = store
  const available = view.hosts.filter(host => !view.connections.some(link => link.hostId === host.id))
  const full = view.connections.length >= view.maxConnections
  return <section>
    <div className="twrc-row">
      <h3>{view.connections.length ? '其他电脑' : '目标电脑'}</h3>
      <Button size="sm" variant="outline" disabled={busy || view.refreshing} onClick={() => void run(() => unwrap(remote.refresh(view.scope)))}>{view.refreshing ? '正在刷新…' : '刷新电脑'}</Button>
    </div>
    {full && <p>{message('connection-limit')}</p>}
    {available.length === 0 && !view.refreshing && !view.problem && <p className="twrc-muted">{view.connections.length ? '暂无其他电脑。' : '还没有发现电脑，请确认目标电脑已登录同一个学校账号并开启远程控制。'}</p>}
    <ul>{available.map(host => <li key={host.id}>
      <div className="twrc-row">
        <div className="twrc-grow"><strong><bdi>{host.name}</bdi></strong> · {host.online ? '在线' : '离线'}
          {host.trust !== 'unknown' && <small>{host.trust === 'revoked' ? '信任已撤销' : '曾经配对'}{host.lastConnected && ` · 上次连接 ${timestamp(host.lastConnected)}`}</small>}
          {!host.online && <small>{host.lastSeenAt ? `最后在线 ${timestamp(host.lastSeenAt)}` : '暂无在线记录'}</small>}
        </div>
        <Button variant="outline" size="sm" disabled={busy || full || !host.online || host.trust === 'revoked'} aria-label={`连接 ${host.name}`}
          onClick={() => void run(() => unwrap(remote.connect(view.scope, host.id)))}>连接</Button>
      </div>
      <details><summary>本机配对管理</summary>
        {host.automatic && <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => unwrap(remote.automatic(view.scope, host.id, false)))}>关闭自动连接</Button>}
        <Confirm busy={busy} label="清除本机配对" description="这不会撤销目标电脑上的授权。下次连接要重新核对数字，并在目标电脑本机确认。"
          action={() => void run(() => unwrap(remote.forget(view.scope, host.id)))} />
      </details>
    </li>)}</ul>{notice}
  </section>
}

function Diagnostics({ store, view }: Pick<Page, 'store' | 'view'>) {
  const { run, busy, notice } = useAction(store)
  const [report, setReport] = useState<Output<'diagnostics'>>()
  return <details>
    <summary>本机信息与连接诊断</summary>
    <p>电脑名称：<bdi>{view.deviceName}</bdi> · 平台上报：{view.reportedPlatform === 'desktop' ? '桌面' : 'Android 兼容模式'}</p>
    <p className="twrc-muted">检查登录、票据和电脑凭据，不发起配对。复制的报告不包含电脑名、身份标识、令牌或会话内容。</p>
    <div className="twrc-actions">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(async () => { setReport(await unwrap(store.remote.diagnostics(view.scope))) })}>{busy ? '检查中…' : '运行诊断'}</Button>
      {report && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(async () => {
        try { await navigator.clipboard.writeText(JSON.stringify(report, null, 2)); return '已复制脱敏报告。' }
        catch { return '无法访问剪贴板，请展开技术详情手动复制。' }
      })}>复制脱敏报告</Button>}
    </div>{notice}
    {report && <>
      <p>凭据存储：{report.storage === 'available' ? '可用' : message(report.storage)}</p>
      <p>入站隔离：{report.guard ? '已启用' : '未就绪'} · 设备偏好：{report.preferences ? '正常' : '读写失败'}</p>
      {report.steps.map((step, i) => <p key={i}>{step.stage} · {step.status ?? ''} {step.code ? message(step.code) : '正常'}</p>)}
      {report.ok && <p>发现 {report.discovered} 台，验证通过 {report.verified} 台。</p>}
      <details><summary>技术详情</summary><pre className="twrc-detail">{JSON.stringify(report, null, 2)}</pre></details>
    </>}
  </details>
}

function Content({ store, view, open }: Page) {
  const { busy, run, notice } = useAction(store)
  const count = pendingCount(view)
  const connected = view.connections.filter(link => link.phase === 'connected').length
  return <>
    {view.development && <p className="twrc-warning">本地开发模式 · 非学校生产服务</p>}
    {view.invalidField && <p className="twrc-warning">请检查配置项 {view.invalidField}。</p>}
    {view.reportedPlatform === 'android' && <p className="twrc-warning">兼容模式：目标电脑和中继会将本机记录为 Android。正式桌面支持请使用 desktop。</p>}
    {view.problem && !view.connections.some(link => link.problem?.code === view.problem?.code) && <Problem problem={view.problem} />}
    {view.account.signedIn && <>
      <p role="status" aria-atomic="true">{view.connections.length ? `已连接 ${connected} 台电脑 · ${count} 项待处理` : '选择要连接的电脑。消息内容端到端加密。'}</p>
      <Interactions view={view} store={store} open={open} />
      {view.connections.length > 0 && <section>
        <h3>当前连接</h3>
        <p className="twrc-muted">关闭设置页不会断开连接。会话位于主页面的「电脑名-工作区名」中，任务在目标电脑执行。</p>
        {view.connections.map(link => <Target key={link.scope} link={link} store={store} view={view} open={open} />)}
      </section>}
      <Available store={store} view={view} />
    </>}
    <Account store={store} view={view} />
    {view.account.signedIn && view.inactive.length > 0 && <details>
      <summary>未连接的远程工作区 · {view.inactive.length}</summary>
      <p>只移除空的本机占位记录，不删除文件或目标电脑上的工作区。</p>
      <ul>{view.inactive.map(workspace => <li key={workspace.id}><bdi>{workspace.title}</bdi>
        <Confirm busy={busy} label="移除占位记录" description={`移除「${workspace.title}」？重新连接时会按需恢复。`}
          action={() => void run(() => unwrap(store.remote.cleanWorkspace(view.scope, workspace.id)))} />
      </li>)}</ul>{notice}
    </details>}
    <Diagnostics store={store} view={view} />
  </>
}

export function RemoteSettings({ store, open }: Props) {
  const { view, failure } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  useEffect(store.enter, [store])
  return <div className="twrc" lang="zh-CN">
    <style>{styles}</style>
    <h2>连接另一台电脑</h2>
    {failure && <div className="twrc-warning" role="alert">{message(failure)} {view && '正在显示上次状态，操作已暂停。'} <Button size="sm" variant="outline" onClick={store.refresh}>重新读取</Button></div>}
    {view ? <fieldset disabled={Boolean(failure)}><Content key={view.scope} store={store} view={view} open={open} /></fieldset>
      : !failure && <p role="status">正在读取连接状态…</p>}
  </div>
}
