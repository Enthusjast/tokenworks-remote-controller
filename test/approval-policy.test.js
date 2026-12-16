import assert from 'node:assert/strict'
import test from 'node:test'
import { allowBlock } from '../lib/approval-policy.js'

const detail = { text: 'curl https://example.edu', truncated: false }

test('allow is refused for desktop-only, escalation and unreadable detail, and permitted otherwise', () => {
  assert.equal(allowBlock({ desktopOnly: true, detail }), 'desktop-only')
  assert.equal(allowBlock({ escalation: true, detail }), 'local-verification-required')
  assert.equal(allowBlock({ escalation: true, desktopOnly: true, detail }), 'desktop-only')
  assert.equal(allowBlock({ detail: { text: '', truncated: false } }), 'approval-detail-required')
  assert.equal(allowBlock({ detail: { text: 'x', truncated: true } }), 'approval-detail-required')
  assert.equal(allowBlock({}), 'approval-detail-required')
  assert.equal(allowBlock({ detail }), undefined)
  assert.equal(allowBlock({ detail, escalation: false }), undefined)
})
