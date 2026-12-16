import React, { useId, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { timestamp, useAction } from './feedback'
import type { Connection, View } from './remote'
import { pendingCount, unwrap, type ViewStore } from './view-store'

type Approval = View['approvals'][number]
type Question = View['questions'][number]
type Source = { store: ViewStore; open: (connection: string, id: string) => Promise<void> }
type Props = Source & { link: Connection; next: () => void }

const blocked: Record<string, string> = {
  'desktop-only': '只能在目标电脑上允许，这里只能拒绝。',
  'local-verification-required': '需要目标电脑本机验证，这里只能拒绝。',
  'approval-detail-required': '详情不完整或已截断，这里只能拒绝。',
}

function Origin({ link, item, show }: { link: Connection; item: Approval | Question; show: () => void }) {
  const source = link.mirror.sessions.find(session => session.id === item.sessionId)
  return <div className="twrc-origin">
    <bdi>{link.hostName}</bdi>{source && <> / <bdi>{source.workspaceTitle.startsWith(`${link.hostName}-`) ? source.workspaceTitle.slice(link.hostName.length + 1) : source.workspaceTitle}</bdi></>}
    {' / '}<button type="button" className="twrc-link" onClick={show}>{item.sessionTitle || item.sessionId}</button>
    {item.createdAt && <small>{timestamp(item.createdAt)}</small>}
  </div>
}

function PendingApproval({ item, link, store, open, next }: Props & { item: Approval }) {
  const { run, busy, notice } = useAction(store)
  const [expanded, setExpanded] = useState(false)
  const reason = useId()
  const decide = (decision: 'allow-once' | 'reject') => void run(async () => {
    await unwrap(store.remote.decide(link.scope, item.id, decision))
    next()
  })
  return <article className="twrc-card" tabIndex={-1}>
    <Origin item={item} link={link} show={() => void run(() => open(link.scope, item.sessionId))} />
    <h4>{item.title || item.toolName || '需要审批'}</h4>
    <p className="twrc-muted">{[item.toolName, item.category].filter(Boolean).join(' · ')}</p>
    {item.reason && <p>{item.reason}</p>}
    {item.detail && <>
      <pre className="twrc-detail" data-expanded={expanded} tabIndex={0}>{item.detail}</pre>
      <button type="button" className="twrc-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起详情' : '展开全部详情'}</button>
    </>}
    {item.block && <p id={reason} className="twrc-warning">{blocked[item.block] ?? blocked['desktop-only']} {item.desktopOnlyReason}</p>}
    <div className="twrc-actions">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => decide('reject')}>拒绝</Button>
      <Button variant="primary" size="sm" aria-describedby={item.block ? reason : undefined} disabled={busy || Boolean(item.block)} onClick={() => decide('allow-once')}>允许一次</Button>
    </div>{notice}
  </article>
}

type Draft = { selected: string[]; custom: string }
function PendingQuestion({ item, link, store, open, next }: Props & { item: Question }) {
  const { run, busy, notice } = useAction(store)
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  const prefix = useId()
  const answers = item.questions.map(question => {
    const draft = drafts.get(question.id)
    const selected = draft?.selected.filter(id => question.options.some(option => option.id === id)) ?? []
    const custom = question.allowCustom && draft?.custom.trim()
    return { questionId: question.id, selected: question.multiSelect ? selected : selected.slice(0, 1), ...(custom ? { custom } : {}) }
  })
  const incomplete = !answers.length || answers.some(answer => !answer.selected.length && !answer.custom)
  return <article className="twrc-card" tabIndex={-1}>
    <Origin item={item} link={link} show={() => void run(() => open(link.scope, item.sessionId))} />
    {item.late && <p>目标电脑已经自行回答。</p>}
    {item.questions.map((question, index) => {
      const { selected } = answers[index]
      const custom = drafts.get(question.id)?.custom ?? ''
      const name = `${prefix}-${index}`
      const change = (draft: Draft) => setDrafts(previous => new Map(previous).set(question.id, draft))
      return <fieldset key={question.id} disabled={busy || item.late}>
        <legend>{question.question}</legend>
        {question.detail && <p>{question.detail}</p>}
        {question.options.map((option, i) => <label className="twrc-choice" key={option.id} htmlFor={`${name}-${i}`}>
          <input id={`${name}-${i}`} type={question.multiSelect ? 'checkbox' : 'radio'} name={name} checked={selected.includes(option.id)}
            onChange={event => change({ custom, selected: !question.multiSelect ? [option.id] : event.target.checked ? [...selected, option.id] : selected.filter(id => id !== option.id) })} />
          <span>{option.label}{option.description && <small>{option.description}</small>}</span>
        </label>)}
        {question.allowCustom && <><label htmlFor={name}>自定义回答或补充说明</label>
          <Input id={name} value={custom} maxLength={8192} onChange={event => change({ selected, custom: event.target.value })} /></>}
      </fieldset>
    })}
    {!item.late && <div className="twrc-actions">
      {incomplete && <span className="twrc-muted">请回答每一道题</span>}
      <Button variant="primary" size="sm" disabled={busy || incomplete} onClick={() => void run(async () => {
        await unwrap(store.remote.answer(link.scope, item.id, answers))
        next()
      })}>提交回答</Button>
    </div>}{notice}
  </article>
}

export function Interactions({ view, store, open }: Source & { view: View }) {
  const section = useRef<HTMLElement>(null)
  const count = pendingCount(view)
  const next = () => {
    const parent = section.current
    const active = document.activeElement?.closest('article')
    if (!parent || !active || !parent.contains(active)) return
    const adjacent = active.nextElementSibling ?? active.previousElementSibling
    if (adjacent instanceof HTMLElement) adjacent.focus()
  }
  if (!view.approvals.length && !view.questions.length) return null
  const links = new Map(view.connections.map(link => [link.scope, link]))
  return <section ref={section}>
    <h3 tabIndex={-1}>{count ? `等待处理 · ${count}` : '已处理的提问'}</h3>
    {[...view.approvals, ...view.questions].map(item => {
      const link = links.get(item.connection)
      if (!link) return null
      const props = { link, store, open, next }
      const key = `${link.scope}:${item.id}`
      return 'toolName' in item ? <PendingApproval key={`a:${key}`} {...props} item={item} /> : <PendingQuestion key={`q:${key}`} {...props} item={item} />
    })}
  </section>
}
