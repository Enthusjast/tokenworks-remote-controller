import { toDisplayItem } from '../vendor/companion-protocol/validation.js'

function display(item) {
  const images = []
  let text
  switch (item.kind) {
    case 'user-message': {
      const lines = []
      for (const part of item.parts) {
        if (part.type === 'text') lines.push(part.text)
        if (part.type === 'image') images.push({ attachmentId: part.attachmentId, name: part.name })
      }
      text = lines.join('\n')
      break
    }
    case 'tool-call':
      text = [item.title || item.toolName, item.input?.text, item.output?.text, item.status].filter(Boolean).join('\n')
      break
    case 'approval': case 'question': text = item.state; break
    case 'assistant-message': case 'notice': text = item.text; break
    default: text = item.label || '此内容需要在电脑上查看'
  }
  return { seq: item.seq, text, kind: item.kind, images }
}

/** The recent window is independent of DSH's append-only log. Older pages never advance the live cursor. */
export class MirrorHistory {
  #limit
  #items = new Map()
  #unfinished = new Map()
  #images = new Map()
  #lastSeq = 0
  #more = false

  constructor(limit) { this.#limit = limit }
  get hasMore() { return this.#more }

  // An oversized delta is unbounded by the protocol's limit. The next connection needs a snapshot.
  requireSnapshot() { this.#lastSeq = 0 }

  resumeParams() {
    if (!this.#lastSeq) return {}
    const refresh = [...this.#unfinished.values()].sort((a, b) => b.item.seq - a.item.seq).slice(0, 50).map(({ item }) => item.id)
    return { sinceSeq: this.#lastSeq, refresh }
  }

  resetDeltas() {
    for (const stream of this.#unfinished.values()) stream.next = 0
  }

  open({ mode, items, hasMore }, project) {
    if (mode === 'snapshot') {
      this.#lastSeq = 0
      this.#more = hasMore
      this.#items.clear()
      this.#unfinished.clear()
      this.#images.clear()
    }
    // The protocol validator guarantees strictly ascending seq within a response.
    for (const item of items) this.upsert(item, project)
  }

  upsert(raw, project) {
    const stream = this.#unfinished.get(raw.id)
    const old = this.#items.get(raw.id) ?? stream?.item
    if (old && raw.rev <= old.rev) return
    const item = toDisplayItem(raw)
    project(item)
    if (item.kind === 'assistant-message' && item.streaming || item.kind === 'tool-call' && item.status === 'running') {
      this.#unfinished.set(item.id, { item, next: stream?.next ?? 0 })
    } else {
      this.#unfinished.delete(item.id)
    }
    this.#indexImages(item)
    this.#lastSeq = Math.max(this.#lastSeq, item.seq)
    this.#items.set(item.id, item)
    if (this.#items.size > this.#limit) {
      let first
      for (const value of this.#items.values()) if (!first || first.seq > value.seq) first = value
      this.#items.delete(first.id)
      this.#more = true
    }
  }

  delta(data, project) {
    const stream = this.#unfinished.get(data.id)
    if (stream?.item.kind !== 'assistant-message' || data.n < stream.next) return
    // Never append across a hole. A full revision repairs the text; a new subscription resets n.
    if (data.n > stream.next) { stream.next = Infinity; return }
    project(data)
    stream.next++
    stream.item = { ...stream.item, text: stream.item.text + data.append }
    if (this.#items.has(data.id)) this.#items.set(data.id, stream.item)
  }

  #indexImages(item) {
    const known = this.#images.get(item.id)
    if (known && item.rev <= known.rev) return
    if (item.kind === 'user-message' && item.parts.some(part => part.type === 'image')) {
      this.#images.set(item.id, { rev: item.rev, ids: item.parts.filter(part => part.type === 'image').map(part => part.attachmentId) })
    } else if (known) {
      // An older page can arrive after a correction removed this image, even outside the recent window.
      this.#images.set(item.id, { rev: item.rev, ids: [] })
    }
  }

  includesImage(id) {
    for (const record of this.#images.values()) if (record.ids.includes(id)) return true
    return false
  }

  recent() {
    return { items: [...this.#items.values()].sort((a, b) => a.seq - b.seq).map(display), hasMore: this.#more }
  }

  older({ items, hasMore }, beforeSeq) {
    const page = []
    for (const raw of items) {
      if (raw.seq >= beforeSeq) continue
      const current = this.#items.get(raw.id)
      const item = current && current.rev >= raw.rev ? current : toDisplayItem(raw)
      this.#indexImages(item)
      page.push(display(item))
    }
    return { items: page, hasMore: hasMore && page.length > 0 }
  }
}
