import React, { useId, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { message, timestamp, useAction } from './feedback'
import type { Connection, Output, Session } from './remote'
import { unwrap, type ViewStore } from './view-store'

type Props = { store: ViewStore; link: Connection; open: (connection: string, id: string) => Promise<void> }
type Page = Output<'history'>
const roles = new Map(Object.entries({ 'assistant-message': '助手', 'user-message': '用户', 'tool-call': '工具', approval: '审批', question: '提问', notice: '通知' }))

function ImagePreview({ store, connection, id, image }: { store: ViewStore; connection: string; id: string; image: Page['items'][number]['images'][number] }) {
  const [src, setSrc] = useState('')
  const { run, busy, notice } = useAction(store)
  const load = (variant: 'thumb' | 'full') => void run(async () => {
    const { data, mediaType } = await unwrap(store.remote.image(connection, id, image.attachmentId, variant))
    if (['image/png', 'image/jpeg', 'image/webp'].includes(mediaType)) setSrc(`data:${mediaType};base64,${data}`)
  })
  return <figure>
    <figcaption>{image.name || '图片附件'}</figcaption>
    {src && <img src={src} alt={image.name || '目标电脑上的图片附件'} />}
    <div className="twrc-actions">
      {!src && <Button size="sm" variant="outline" disabled={busy} onClick={() => load('thumb')}>预览图片</Button>}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => load('full')}>加载原图</Button>
      {src && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSrc('')}>隐藏</Button>}
      {busy && <span role="status">正在从目标电脑读取…</span>}
    </div>{notice}
  </figure>
}

function History({ store, link, id }: Pick<Props, 'store' | 'link'> & { id: string }) {
  const [page, setPage] = useState<Page>()
  const { run, busy, notice } = useAction(store)
  const viewport = useRef<HTMLDivElement>(null)
  const read = (before: number | null) => void run(async () => {
    const earlier = await unwrap(store.remote.history(link.scope, id, before))
    const box = viewport.current
    const anchor = box?.firstElementChild
    const top = anchor?.getBoundingClientRect().top
    setPage(before && page ? { ...earlier, items: [...earlier.items, ...page.items] } : earlier)
    if (before && anchor && box && top !== undefined) requestAnimationFrame(() => {
      if (anchor.isConnected) box.scrollTop += anchor.getBoundingClientRect().top - top
    })
  })
  return <div className="twrc-history">
    <div className="twrc-actions">
      {page?.hasMore && page.items.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => read(page.items[0].seq)}>加载更早记录</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => read(null)}>{busy ? '读取中…' : page ? '刷新最近记录' : '读取最近记录'}</Button>
    </div>{notice}
    {page && !page.items.length && <p>会话暂无记录。</p>}
    {page && <div ref={viewport} className="twrc-history-items" tabIndex={0}>
      {page.items.map(item => <article key={item.seq}>
        <small>{roles.get(item.kind) ?? '其他内容'} · {item.seq}</small>
        <pre>{item.text}</pre>
        {item.images.map((image, index) => <ImagePreview key={`${image.attachmentId}:${index}`} store={store} connection={link.scope} id={id} image={image} />)}
      </article>)}
    </div>}
  </div>
}

const stateLabel = new Map(Object.entries({ idle: '空闲', running: '运行中', waiting: '等待处理', queued: '等待同步', paused: '已暂停', attaching: '发布中', replaying: '同步历史', failed: '同步失败' }))
function SessionRow({ store, open, link, session }: Props & { session: Session }) {
  const { run, busy, notice } = useAction(store)
  const [reading, setReading] = useState(false)
  const [models, setModels] = useState<Output<'models'>>()
  const [choice, setChoice] = useState('')
  const { upload, id } = session
  const live = ['idle', 'running', 'waiting'].includes(session.state)
  return <li>
    <button className="twrc-link" type="button" disabled={busy} onClick={() => void run(() => open(link.scope, id))}>{session.title || '空白会话'}</button>
    <small>{session.workspaceTitle} · {session.model || '模型未知'} · {stateLabel.get(session.state) ?? session.state}</small>
    {upload && <label>正在上传图片 {upload.completed}/{upload.total} <progress value={upload.completed} max={upload.total} /></label>}
    {session.issues.map(issue => <div className="twrc-warning" key={`${issue.code}:${issue.requestId ?? ''}`}>
      {message(issue.code)}{' '}
      {issue.requestId && ['prompt-uncertain', 'attachment-upload-failed'].includes(issue.code) && <Button variant="outline" size="sm" disabled={busy || !live}
        onClick={() => void run(() => unwrap(store.remote.retry(link.scope, id, issue.requestId!)))}>用原编号重试</Button>}
    </div>)}
    {live && <button type="button" aria-expanded={reading} className="twrc-link" onClick={() => setReading(!reading)}>{reading ? '收起' : `历史与图片${session.hasMore ? '（有更早记录）' : ''}`}</button>}
    {reading && <History store={store} link={link} id={id} />}
    {session.state === 'idle' && link.mirror.capabilities.includes('models.select') && <details>
      <summary>选择目标端模型</summary>
      {!models ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => setModels(await unwrap(store.remote.models(link.scope))))}>读取可用模型</Button>
        : <div className="twrc-form">
          <label>下次使用的模型 <select value={choice} disabled={busy} onChange={event => setChoice(event.target.value)}>
            <option value="">请选择</option>{models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select></label>
          <Button size="sm" variant="outline" disabled={busy || !choice} onClick={() => void run(async () => {
            await unwrap(store.remote.selectModel(link.scope, id, choice))
            return '已提交模型选择，以目标电脑后续回合为准。'
          })}>应用到目标电脑</Button>
        </div>}
    </details>}{notice}
  </li>
}

export function Sessions(props: Props) {
  const { link, store, open } = props
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Output<'search'>>()
  const [expanded, setExpanded] = useState(false)
  const { run, busy, notice } = useAction(store)
  const field = useId()
  const sessions = link.mirror.sessions
  const attention = sessions.filter(session => session.issues.length || session.upload)
  return <>
    <details open={expanded || attention.length > 0} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>远程会话 · {sessions.length}{attention.length > 0 && ` · ${attention.length} 项需要关注`}</summary>
      {link.mirror.capabilities.includes('sessions.search') && <form onSubmit={event => {
        event.preventDefault()
        if (query.trim()) void run(async () => { setResults(await unwrap(store.remote.search(link.scope, query.trim()))) })
      }}>
        <label htmlFor={field}>搜索目标电脑上的会话</label>
        <div className="twrc-form"><Input type="search" id={field} value={query} maxLength={512} disabled={busy} onChange={event => { setQuery(event.target.value); setResults(undefined) }} />
          <Button type="submit" size="sm" variant="outline" disabled={busy || !query.trim()}>搜索</Button></div>
      </form>}
      {notice}
      {results && <><p role="status">找到 {results.length} 条会话</p><ul>{results.map(item => <li key={item.id}>
        <button className="twrc-link" type="button" disabled={busy} onClick={() => void run(() => open(link.scope, item.id))}>{item.title || '空白会话'}</button>
        <small>{timestamp(item.updatedAt)}</small>
      </li>)}</ul></>}
      <p className="twrc-muted">在主页面打开会话即可发送消息。这里显示最近同步的记录，图片需要手动加载。</p>
      {!link.mirror.capabilities.includes('attachments.image') && <p className="twrc-warning">目标端不支持图片，请只发送文字。</p>}
      {!link.mirror.capabilities.includes('sessions.create') && <p className="twrc-muted">此电脑不支持远程新建会话。</p>}
      {!link.mirror.capabilities.includes('sessions.cancel') && <p className="twrc-muted">停止任务需要在目标电脑操作。</p>}
      {expanded && <ul>{sessions.map(session => <SessionRow {...props} session={session} key={session.id} />)}</ul>}
    </details>
  </>
}
