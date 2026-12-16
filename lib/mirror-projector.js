import { randomUUID } from 'node:crypto'
import { AssistantStreamAccumulator, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createInertStream, inertImages } from './markdown-inert.js'

const ITEM_WINDOW = 4096
const ACTORS = new Map([['this-device', '本机'], ['other-device', '其他设备'], ['desktop', '目标电脑'], ['system', '系统']])
const LEVELS = new Map([['info', '提示'], ['warning', '警告'], ['error', '错误']])
const APPROVALS = new Map([['allowed', '已允许'], ['rejected', '已拒绝'], ['cancelled', '已取消']])
const QUESTIONS = new Map([['answered', '已回答'], ['closed', '已关闭']])

/** 协议侧的有界修订窗口。只保留流式条目的原文；seq 水位阻止旧快照把淘汰的条目当新消息。 */
class RemoteItems {
  #items = new Map()
  #through = 0

  update(item, project) {
    const previous = this.#items.get(item.id)
    const rev = item.rev ?? 1
    if (previous ? previous.rev >= rev : item.seq <= this.#through) return
    const record = previous ?? { seq: item.seq }
    project(record)
    record.rev = rev
    if (previous) return
    this.#items.set(item.id, record)
    if (this.#items.size > ITEM_WINDOW) {
      const oldest = this.#items.keys().next().value
      this.#through = Math.max(this.#through, this.#items.get(oldest).seq ?? 0)
      this.#items.delete(oldest)
    }
  }

  delta({ id, n, append }) {
    const record = this.#items.get(id)
    if (!record?.streaming || typeof append !== 'string' || n < record.next) return
    // 缺片后不再拼接不完整的尾部，等待下一份权威全文或一次新的订阅。
    if (n !== record.next) { record.blocked = true; return }
    if (record.blocked) return
    record.next++
    record.raw += append
    return record
  }

  resetDeltas() {
    for (const record of this.#items.values()) {
      if (record.streaming) { record.next = 0; record.blocked = false }
    }
  }

  clear() { this.#items.clear() }
}

function userMessage(item) {
  let text = ''
  for (const part of item.parts ?? []) {
    if (part.type === 'text') text += part.text
    else if (part.type === 'image') text += '（远端图片，请在远程历史中按需查看）'
    else text += '（此内容需要在目标电脑上查看）'
  }
  const body = inertImages(text || '（此内容需要在目标电脑上查看）')
  return createUserMessage({ content: [{ type: 'text', text: body }], source: { kind: 'user' } })
}

function notice(item) {
  switch (item.kind) {
    case 'notice': return `【远端${LEVELS.get(item.level) ?? '提示'}】${inertImages(item.text)}`
    case 'approval': {
      const result = APPROVALS.get(item.state)
      if (result) return `【历史审批】${result}（${ACTORS.get(item.by) ?? '未知来源'}）`
      return
    }
    case 'question': {
      const result = QUESTIONS.get(item.state)
      if (result) return `【历史提问】${result}`
      return
    }
    default: return '（此内容需要在目标电脑上查看）'
  }
}

function toolText(part) {
  return inertImages(part?.text ?? '') + (part?.truncated ? '\n（内容已截断）' : '')
}

/** 一个 DSH Agent 同时只有一个直播 attempt，历史与实时共用 turnId 和修订规则。 */
export class MirrorProjector {
  #agent
  #items = new RemoteItems()
  #turn = 0
  #current
  #revision = 0
  #attempt
  #delay
  #timer
  #onBegin
  metrics = { deltas: 0, textFrames: 0, corrections: 0 }

  constructor(agent, delay, onBegin) {
    this.#agent = agent
    this.#delay = delay
    this.#onBegin = onBegin
  }

  get active() { return !!this.#current }
  get turn() { return this.#turn }

  begin(turnId) {
    if (turnId && this.#current?.id && this.#current.id !== turnId) this.end()
    if (this.#current) {
      this.#current.id ??= turnId
      return this.#current
    }
    const turn = this.#turn + 1
    this.#agent.session.append('turn/start', { turn })
    this.#turn = turn
    this.#current = { id: turnId, turn, step: 0 }
    this.#onBegin()
    return this.#current
  }

  #step(position) {
    if (position.step) return
    this.#agent.session.append('step/start', { turn: position.turn, step: 1 })
    position.step = 1
  }

  end(reason = { kind: 'completed' }) {
    if (!this.#current) return
    if (this.#attempt) this.#settle(true)
    const { turn, step } = this.#current
    if (step) this.#agent.session.append('step/end', { turn, step })
    this.#agent.session.append('turn/end', { turn, reason })
    this.#current = undefined
  }

  applyItem(item) {
    this.#items.update(item, record => {
      if (item.kind === 'user-message' && (record.done || this.#agent.inbox.duplicate(item))) return
      // 延迟到达的工具结果或全文修订仍属于原回合，不能关掉更新的回合。
      const position = record.position ??= this.begin(item.turnId)
      if (item.kind === 'user-message') {
        const message = this.#agent.inbox.claim(item, position.turn) ?? userMessage(item)
        this.#step(position)
        this.#agent.session.append('user/message', message, { surfaceOp: 'append' })
        record.done = true
        return
      }
      this.#step(position)
      if (item.kind === 'assistant-message') return this.#assistant(record, item)
      this.flush()
      if (item.kind === 'tool-call') return this.#tool(record, item)
      const text = notice(item)
      if (text && text !== record.settled) this.#commit(record, text)
    })
  }

  applyDelta(delta) {
    const record = this.#items.delta(delta)
    if (!record) return
    this.metrics.deltas++
    if (this.#attempt?.record === record) this.#append(delta.append)
    else this.#start(record)
  }

  #assistant(record, item) {
    const text = item.text ?? ''
    const streaming = item.streaming === true
    if (!streaming && !record.streaming) {
      const safe = inertImages(text)
      if (safe !== record.settled) this.#commit(record, safe)
      return
    }
    const old = record.raw ?? ''
    record.raw = text
    record.next ??= 0
    record.streaming = streaming
    if (this.#attempt?.record === record && !text.startsWith(old)) {
      // 原生帧只能追加。撤销临时流，然后从新全文重建，不能让旧尾部进入日志。
      this.metrics.corrections++
      this.#abandon()
    }
    if (this.#attempt?.record !== record) this.#start(record)
    else if (text.length > old.length) this.#append(text.slice(old.length))
    if (!streaming) this.#settle(false)
  }

  #tool(record, item) {
    const { turn, step } = record.position
    const callId = item.callId
    record.callSeq ??= this.#agent.session.append('tool/call', {
      turn, step, callId, name: inertImages(item.toolName), arguments: toolText(item.input),
    }).seq
    if (record.done || item.status === 'running') return
    const failed = item.status === 'error' || item.status === 'denied'
    this.#agent.session.append('tool/result', {
      turn, step,
      message: {
        id: randomUUID(), role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
        content: [{ type: 'text', text: toolText(item.output) }],
        ...(failed ? { isError: true } : {}),
      },
      ...(failed ? { error: { name: 'RemoteToolError', code: item.status } } : {}),
    }, { surfaceOp: 'append', sourceEventSeqs: [record.callSeq] })
    record.done = true
  }

  #frame(frame) {
    this.#agent.notify('agent/assistant-stream', { frame: { ...frame, revision: ++this.#revision } })
  }

  #start(record) {
    if (this.#attempt) this.#abandon()
    const { turn, step } = record.position
    const attemptId = randomUUID()
    this.#attempt = {
      record, attemptId, index: 0, text: '', pending: '', inert: createInertStream(), stream: new AssistantStreamAccumulator(),
    }
    this.#frame({ type: 'start', attemptId, turn, step })
    this.#chunk({ type: 'block-start', index: 0, blockType: 'text' })
    if (record.raw) this.#append(record.raw)
  }

  #chunk(chunk) {
    const attempt = this.#attempt
    const timed = attempt.stream.push({ time: Date.now(), chunk })
    this.#frame({ type: 'chunk', attemptId: attempt.attemptId, index: attempt.index++, ...timed })
  }

  #append(raw) {
    const attempt = this.#attempt
    attempt.pending += attempt.inert.push(raw)
    if (!attempt.pending) return
    if (!attempt.text || !this.#delay || attempt.pending.length >= 4096) this.flush()
    else this.#timer ??= setTimeout(() => this.flush(), this.#delay)
  }

  flush() {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const attempt = this.#attempt
    if (!attempt?.pending) return
    const text = attempt.pending
    attempt.pending = ''
    attempt.text += text
    this.metrics.textFrames++
    this.#chunk({ type: 'text-delta', index: 0, text })
  }

  #abandon() {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const { attemptId, index } = this.#attempt
    this.#attempt = undefined
    this.#frame({ type: 'end', attemptId, index, outcome: { kind: 'abandoned' } })
  }

  #settle(interrupted) {
    const attempt = this.#attempt
    attempt.pending += attempt.inert.flush()
    this.flush()
    const { record, attemptId, text, stream } = attempt
    this.#chunk({ type: 'block-end', index: 0, block: { type: 'text', text } })
    const seq = this.#commit(record, text, stream.snapshot(), interrupted)
    record.streaming = false
    record.raw = undefined
    this.#attempt = undefined
    this.#frame({ type: 'end', attemptId, index: attempt.index, outcome: { kind: 'committed', eventType: 'assistant/message', seq } })
  }

  #commit(record, text, stream = [], interrupted = false) {
    const { turn, step } = record.position
    const message = createAssistantMessage({ content: [{ type: 'text', text }], source: this.#agent.model.current() ?? { provider: 'tokenworks-remote', model: 'remote' } })
    const event = this.#agent.session.append('assistant/message', {
      turn, step, message, stream, ...(interrupted ? { interrupted: true } : {}),
    }, { surfaceOp: 'append' })
    record.settled = event.data?.message.content[0].text ?? text
    return event.seq
  }

  pause() {
    this.flush()
    this.#items.resetDeltas()
  }

  dispose() {
    if (this.#attempt) this.#abandon()
    this.#items.clear()
    this.#current = undefined
  }
}
