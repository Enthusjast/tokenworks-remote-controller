/**
 * Why this controller may not send `allow-once` for an approval, or undefined when it may.
 *
 * The target computer remains the authority; these checks only stop the controller from offering
 * what it is not entitled to grant:
 * - `desktopOnly` (companion-v1 v1.1): only the target computer may allow it.
 * - `escalation` (companion-v1 v1.2): a remote client may allow it only after local user verification.
 *   This desktop controller has no such verification yet, so it stays reject-only.
 * - missing or truncated detail: the owner cannot see what would run.
 */
export function allowBlock(approval) {
  if (approval?.desktopOnly === true) return 'desktop-only'
  if (approval?.escalation === true) return 'local-verification-required'
  if (typeof approval?.detail?.text !== 'string' || !approval.detail.text.trim() || approval.detail.truncated !== false) return 'approval-detail-required'
  return undefined
}

const fail = code => Object.assign(new Error(code), { code })

/** Only option ids (labels on older hosts without ids) are accepted. Never reinterpret a stale option as custom text. */
function mapAnswers(questions, answers) {
  const remaining = new Map(questions.map(question => [question.id, question]))
  if (!Array.isArray(answers) || !answers.length || answers.length !== questions.length || remaining.size !== questions.length) throw fail('answer-incomplete')
  return answers.map(answer => {
    const questionId = answer?.questionId
    const question = remaining.get(questionId)
    if (!question || !Array.isArray(answer.selected) || answer.custom !== undefined && typeof answer.custom !== 'string') throw fail('answer-incomplete')
    remaining.delete(questionId)
    const options = new Set(question.options.map(option => option.id ?? option.label))
    const selected = [...new Set(answer.selected)]
    const custom = answer.custom?.trim()
    if (selected.some(id => !options.has(id)) || !question.multiSelect && selected.length > 1 ||
        custom && question.allowCustom === false || !selected.length && !custom) throw fail('answer-incomplete')
    return { questionId, selected, ...(custom ? { custom } : {}) }
  })
}

/** These requests must never be published to the native approval / question waterfalls. */
export class PendingInteractions {
  approvals = new Map()
  questions = new Map()
  #submitting = new Set()

  drop(sessionId) {
    for (const map of [this.approvals, this.questions]) {
      for (const [id, item] of map) if (item.sessionId === sessionId) map.delete(id)
    }
  }

  snapshot(index) {
    const common = item => ({
      id: item.id, sessionId: item.sessionId, createdAt: item.createdAt,
      sessionTitle: item.sessionTitle ?? index.get(item.sessionId)?.title ?? '',
    })
    return {
      approvals: [...this.approvals.values()].filter(item => index.has(item.sessionId)).map(item => {
        const block = allowBlock(item)
        return {
          ...common(item), toolName: item.toolName, category: item.category, title: item.title,
          reason: item.reason ?? '', detail: item.detail?.text ?? '',
          ...(item.desktopOnlyReason ? { desktopOnlyReason: item.desktopOnlyReason } : {}),
          ...(block ? { block } : {}),
        }
      }),
      questions: [...this.questions.values()].filter(item => index.has(item.sessionId)).map(item => ({
        ...common(item), late: item.late === true,
        questions: item.questions.map(question => ({
          id: question.id, question: question.question, detail: question.detail ?? '',
          multiSelect: question.multiSelect === true, allowCustom: question.allowCustom !== false,
          options: question.options.map(option => ({ id: option.id ?? option.label, label: option.label ?? option.id, ...(option.description ? { description: option.description } : {}) })),
        })),
      })),
    }
  }

  async decide(channel, index, id, decision) {
    const item = this.approvals.get(id)
    if (!item || !index.has(item.sessionId)) throw fail('approval-gone')
    if (decision !== 'reject' && decision !== 'allow-once') throw fail('approval-decision-invalid')
    if (decision === 'allow-once' && allowBlock(item)) throw fail('approval-blocked')
    await this.#submit(this.approvals, item, () => channel.request('approvals.answer', { id, decision }))
  }

  async answer(channel, index, id, answers) {
    const item = this.questions.get(id)
    if (!item || !index.has(item.sessionId)) throw fail('question-gone')
    if (item.late === true) throw fail('question-late')
    const mapped = mapAnswers(item.questions, answers)
    await this.#submit(this.questions, item, () => channel.request('questions.answer', { id, answers: mapped }))
  }

  async #submit(map, item, send) {
    if (this.#submitting.has(item)) throw fail('busy')
    this.#submitting.add(item)
    try {
      await send()
      // A replacement from a newer watch (or question.update) survives a late response.
      if (map.get(item.id) === item) map.delete(item.id)
    } finally {
      this.#submitting.delete(item)
    }
  }
}
