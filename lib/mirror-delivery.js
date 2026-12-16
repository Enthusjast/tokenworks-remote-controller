import { randomUUID } from 'node:crypto'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const INPUT_ERRORS = new Set(['attachment-unavailable', 'too-large', 'not-supported', 'bad-request'])
const RECENT_RECEIPTS = 1024

export function deliveryError(code) { return Object.assign(new Error(code), { code }) }

/**
 * DSH 只区分 pending、claimed、discarded；协议的 sending、accepted 和结果未定
 * 均仍是 pending。只在真的开始发送时登记请求，故重放或其他设备的输入不会抢走队列项。
 */
export class MirrorInbox {
  #agent
  #lists = { 'next-turn': [], 'next-step': [] }
  #cursor = { 'next-turn': 0, 'next-step': 0 }
  #entries = new Map()
  #requests = new Map()
  #claimed = new Set()
  #rejected

  constructor(agent) { this.#agent = agent }

  get nextTurn() { return this.#lists['next-turn'] }
  get nextStep() { return this.#lists['next-step'] }
  get hasPending() { return this.#entries.size > 0 }
  get submitted() {
    for (const entry of this.#requests.values()) if (entry.issue !== 'attachment-upload-failed') return true
    return false
  }
  get issues() {
    const result = this.#rejected ? [this.#rejected] : []
    for (const { requestId, issue } of this.#requests.values()) if (issue) result.push({ code: issue, requestId })
    return result
  }

  clear() {
    // sessions.cancel 取消活动回合，不能撤回已经交给远端的排队输入。
    for (const target of ['next-step', 'next-turn']) {
      const list = this.#lists[target]
      let end = list.length
      for (let at = end - 1; at >= -1; at--) {
        if (at >= 0 && !this.#locked(list[at])) continue
        if (end > at + 1) this.splice(target, at + 1, end - at - 1, [])
        end = at
      }
    }
  }

  append(target, message) { this.splice(target, this.#lists[target].length, 0, [message]) }
  prepend(target, message) { this.splice(target, 0, 0, [message]) }
  replace(id, message) { return this.#edit(id, [message]) }
  remove(id) { return this.#edit(id, []) }

  #locked(message) {
    const entry = this.#entries.get(message.id)
    return entry.requestId && entry.issue !== 'attachment-upload-failed'
  }

  #edit(id, inserted) {
    const entry = this.#entries.get(id)
    if (!entry) return false
    this.splice(entry.target, this.#lists[entry.target].indexOf(entry.message), 1, inserted)
    return true
  }

  splice(target, start, deleteCount, inserted) {
    const list = this.#lists[target]
    const offset = Math.trunc(start) || 0 // DSH 的无损 JSON 日志也拒绝负零。
    const at = offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length)
    const count = Math.min(Math.max(Math.trunc(deleteCount) || 0, 0), list.length - at)
    if (!count && !inserted.length) return []
    for (let i = at; i < at + count; i++) {
      if (this.#locked(list[i])) {
        this.#agent.warn('prompt-delivered')
        throw deliveryError('prompt-delivered')
      }
    }
    const seen = inserted.length > 1 ? new Set() : undefined
    const replaced = count > 1 && inserted.length ? new Set() : undefined
    if (replaced) for (let i = at; i < at + count; i++) replaced.add(list[i].id)
    for (const { id } of inserted) {
      const retained = count === 1 ? list[at].id === id : replaced?.has(id)
      if (seen?.has(id) || (this.#entries.has(id) && !retained)) {
        throw new Error(`message "${id}" is already pending`)
      }
      seen?.add(id)
    }
    return this.#commit(target, at, count, inserted, false)
  }

  #commit(target, start, count, inserted, claim) {
    const list = this.#lists[target]
    // append 失败时内存、索引和通知都保持不变。
    this.#agent.session.append('agent/inbox/spliced', {
      target, start, ...(count ? { removedCount: count } : {}), inserted,
      ...(count && !claim ? { outcome: 'canceled' } : {}),
    })
    const removed = list.splice(start, count, ...inserted)
    const cursor = this.#cursor[target]
    if (start < cursor) this.#cursor[target] = inserted.length ? start : Math.max(start, cursor - count)
    let issueRemoved = false
    for (const message of removed) {
      const { requestId, issue } = this.#entries.get(message.id)
      issueRemoved ||= !!issue
      this.#entries.delete(message.id)
      if (requestId) this.#requests.delete(requestId)
    }
    for (const message of inserted) this.#entries.set(message.id, { message, target })
    if (!claim) for (const message of removed) this.#agent.notify('agent/inbox/discarded', { message })
    for (const message of inserted) this.#agent.notify('agent/inbox/inserted', { message })
    if (issueRemoved && !claim) this.#agent.changed()
    return removed
  }

  /** 每个队列独立 FIFO；普通输入的网络等待不能阻塞 steering。 */
  next(target) {
    const list = this.#lists[target]
    while (this.#cursor[target] < list.length) {
      const message = list[this.#cursor[target]++]
      const entry = this.#entries.get(message.id)
      if (entry.requestId && entry.state !== 'retry') continue
      if (!entry.requestId) {
        const rpc = message.source?.rpcId
        const id = UUID.test(rpc) ? rpc : UUID.test(message.id) ? message.id : randomUUID()
        // 非 RPC 消息允许在认领后以相同的本地消息 id 再入队；不要重用已结算的幂等键。
        if (this.#requests.has(id) || (id === rpc && this.#claimed.has(id))) {
          this.#commit(target, this.#cursor[target] - 1, 1, [], false)
          this.#rejected = { code: 'prompt-rejected', requestId: id }
          this.#agent.changed()
          continue
        }
        entry.requestId = this.#claimed.has(id) ? randomUUID() : id
        this.#requests.set(entry.requestId, entry)
        if (this.#rejected?.requestId === entry.requestId) {
          this.#rejected = undefined
          this.#agent.changed()
        }
      }
      entry.state = 'sending'
      return entry
    }
  }

  retry(requestId) {
    const entry = this.#requests.get(requestId)
    if (!entry?.issue || entry.state !== 'failed') throw deliveryError('not-retryable')
    entry.state = 'retry'
    entry.issue = undefined
    this.#cursor[entry.target] = Math.min(this.#cursor[entry.target], this.#lists[entry.target].indexOf(entry.message))
    this.#agent.changed()
  }

  async deliver(entry, source) {
    const { requestId, message, target } = entry
    try {
      await source.prompt({ requestId, mode: target === 'next-step' ? 'interrupt' : 'queue', message })
    } catch (error) {
      // 回证可能早于 RPC 结果。重试的本地失败也不能推翻上一次尚未确认的提交。
      if (this.#requests.get(requestId) !== entry) return
      if (entry.uncertain || error?.code === 'attachment-upload-failed' || error?.uncertain === true) {
        entry.uncertain ||= error?.uncertain === true && error?.code !== 'attachment-upload-failed'
        entry.state = 'failed'
        entry.issue = entry.uncertain ? 'prompt-uncertain' : 'attachment-upload-failed'
      } else {
        this.#commit(target, this.#lists[target].indexOf(message), 1, [], false)
        this.#rejected = { code: INPUT_ERRORS.has(error?.code) ? error.code : 'prompt-rejected', requestId }
      }
      this.#agent.changed()
      return
    }
    if (this.#requests.get(requestId) !== entry) return
    entry.state = 'accepted'
    if (this.#rejected) {
      this.#rejected = undefined
      this.#agent.changed()
    }
  }

  duplicate(item) { return item.from === 'this-device' && this.#claimed.has(item.requestId) }

  claim(item, turn) {
    if (item.from !== 'this-device' || !item.requestId) return
    const entry = this.#requests.get(item.requestId)
    if (!entry || entry.issue === 'attachment-upload-failed') return
    const { target, message } = entry
    this.#commit(target, this.#lists[target].indexOf(message), 1, [], true)
    this.#claimed.add(item.requestId)
    if (this.#claimed.size > RECENT_RECEIPTS) this.#claimed.delete(this.#claimed.values().next().value)
    this.#agent.notify('agent/inbox/claimed', { message, turn })
    if (entry.issue || this.#rejected) {
      this.#rejected = undefined
      this.#agent.changed()
    }
    return message
  }

  dispose() {
    this.#requests.clear()
    this.#entries.clear()
    this.#claimed.clear()
    this.#rejected = undefined
    this.nextTurn.length = this.nextStep.length = 0
  }
}
