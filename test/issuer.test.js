import assert from 'node:assert/strict'
import test from 'node:test'
import { IssuerClient, probeDeviceAccess } from '../lib/issuer.js'
import { makeIssuer } from '../lib/probe.js'

const bootstrapUrl = 'https://school.example/ai/api/v1/bootstrap'
const relayUrl = 'https://relay.example/base/'
const configuration = { remote: { relay_url: relayUrl, credential_issuer: 'issuer', credential_jwks_url: 'https://school.example/jwks' } }

function client({ ticketStatus = 200, error, bootstrap = configuration, signalCheck } = {}) {
  return new IssuerClient({
    bootstrapUrl,
    async authorizedFetch(url, request) {
      assert.equal(request.redirect, 'error')
      signalCheck?.(request.signal)
      if (url === bootstrapUrl) return Response.json(bootstrap)
      assert.equal(url, 'https://school.example/ai/api/v1/relay/tickets')
      assert.deepEqual(JSON.parse(request.body), { role: 'device' })
      return Response.json(ticketStatus === 200 ? { ticket: 'private-ticket', account: 'private-account' } : { error, secret: 'private-error' }, { status: ticketStatus })
    },
    async fetch(url, request) {
      assert.equal(url, relayUrl + 'v1/hosts')
      assert.equal(request.headers.get('authorization'), 'Bearer private-ticket')
      assert.equal(request.redirect, 'error')
      return Response.json({ hosts: [{ credential: 'private-credential' }] })
    },
  })
}

test('ticket probe uses an unbound, single-use device ticket and returns only safe diagnostics', async () => {
  assert.deepEqual(await probeDeviceAccess(client()), {
    ok: true,
    steps: [{ stage: 'bootstrap', status: 200 }, { stage: 'ticket', status: 200 }, { stage: 'hosts', status: 200 }],
    discovered: 1,
  })
})

test('ticket failures preserve their stage, authentication semantics and safe Retry-After delay', async () => {
  for (const [fail, expected] of [
    [() => { throw new TypeError('socket closed') }, { code: 'network' }],
    [() => { throw Object.assign(new Error(), { code: 'login-expired', status: 400 }) }, { code: 'login-expired', status: 400 }],
    [() => Response.json({ error: 'private' }, { status: 429, headers: { 'retry-after': '27' } }), { code: 'rate-limited', status: 429, retryAfterMs: 27000 }],
  ]) {
    const issuer = makeIssuer({ bootstrapUrl, authorizedFetch: async url => url === bootstrapUrl ? Response.json(configuration) : fail() })
    assert.deepEqual((await probeDeviceAccess(issuer)).steps, [{ stage: 'bootstrap', status: 200 }, { stage: 'ticket', ...expected }])
  }
})

test('probe distinguishes an unbound token, missing device entitlement and missing remote configuration', async () => {
  for (const [input, step] of [
    [{ ticketStatus: 401, error: 'token_not_bound' }, { stage: 'ticket', status: 401, code: 'dpop-required' }],
    [{ ticketStatus: 403 }, { stage: 'ticket', status: 403, code: 'device-role-unavailable' }],
    [{ bootstrap: {} }, { stage: 'bootstrap', status: 200, code: 'remote-unavailable' }],
    [{ bootstrap: { remote: { ...configuration.remote, relay_url: 'http://relay.example/' } } }, { stage: 'bootstrap', status: 200, code: 'invalid-configuration' }],
  ]) {
    const report = await probeDeviceAccess(client(input))
    assert.equal(report.ok, false)
    assert.deepEqual(report.steps.at(-1), step)
  }
})

test('account cancellation aborts an issuer request and produces no stale probe result', async () => {
  const stop = new AbortController()
  const probe = probeDeviceAccess(new IssuerClient({ bootstrapUrl, authorizedFetch(_url, { signal }) {
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } }), { signal: stop.signal })
  stop.abort(new DOMException('Account changed', 'AbortError'))
  await assert.rejects(probe, { name: 'AbortError' })
})

test('a refused device role carries the public facts needed to diagnose it', async () => {
  const refused = () => Response.json({ error: 'forbidden' }, { status: 403 })
  const withAgent = new IssuerClient({
    bootstrapUrl, userAgent: 'TokenWorks/0.2.207', clientId: 'cn.edu.ustc.tokenworks',
    async authorizedFetch() { return refused() },
  })
  await assert.rejects(withAgent.ticket(undefined), error => {
    assert.equal(error.code, 'device-role-unavailable')
    assert.equal(error.status, 403)
    assert.match(error.detail, /TokenWorks\/0\.2\.207/)
    assert.match(error.detail, /cn\.edu\.ustc\.tokenworks/)
    return true
  })
  const withoutAgent = new IssuerClient({ bootstrapUrl, async authorizedFetch() { return refused() } })
  await assert.rejects(withoutAgent.ticket(undefined), error => {
    assert.match(error.detail, /没有带 User-Agent/)
    return true
  })
})
