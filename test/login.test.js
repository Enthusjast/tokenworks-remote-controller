import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SchoolSession } from '../lib/login/session.js'
import { schoolSession } from '../lib/probe.js'

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const jktOf = jwk => createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url')

function secureServices() {
  const key = randomBytes(32)
  return {
    async secureStorageStatus() { return { available: true } },
    async secureStorageEncrypt(base64) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(Buffer.from(base64, 'base64')), cipher.final(), cipher.getAuthTag()]).toString('base64')
    },
    async secureStorageDecrypt(base64) {
      const data = Buffer.from(base64, 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(-16))
      return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('base64')
    },
  }
}

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
async function school(t, { mismatch = false, unauthorizedOnce = false, holdToken, callbackPort = 0, registration = {}, now = Date.now,
  fetch, onChange, onAttempt, claims: idClaims = {} } = {}) {
  const kid = 'school-key'
  const clientId = registration.clientId ?? 'desktop-client'
  const directory = await mkdtemp(join(tmpdir(), 'tw-school-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const seen = { tokens: [], resources: [], revoked: 0, nonceChallenges: 0, revokeDpop: undefined }
  let unauthorized = unauthorizedOnce
  let authorizationURL
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const body = await new Promise(resolve => { let text = ''; request.on('data', chunk => { text += chunk }); request.on('end', () => resolve(text)) })
    const origin = `http://127.0.0.1:${server.address().port}`
    const json = (status, value, headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify(value))
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, jwks_uri: `${origin}/jwks`,
        revocation_endpoint: `${origin}/revoke`, dpop_signing_alg_values_supported: ['ES256'], authorization_response_iss_parameter_supported: true,
      })
    }
    if (url.pathname === '/jwks') return json(200, { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }] })
    if (url.pathname === '/revoke') {
      seen.revoked += 1
      seen.revokeDpop = request.headers.dpop
      response.writeHead(200).end()
      return
    }
    if (url.pathname === '/token') {
      const [header, claims, signature] = (request.headers.dpop ?? '').split('.')
      assert.ok(header, 'the token endpoint requires a DPoP proof')
      const jwk = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).jwk
      const key = createPublicKey({ key: jwk, format: 'jwk' })
      assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), 'proof signature')
      const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))
      assert.equal(parsed.htm, 'POST')
      assert.equal(parsed.htu, `${origin}/token`)
      assert.equal(parsed.ath, undefined, 'token requests carry no access-token hash')
      if (Math.abs(parsed.iat - Math.floor(Date.now() / 1000)) > 300) return json(400, { error: 'invalid_dpop_proof' })
      const form = new URLSearchParams(body)
      seen.tokens.push(form.get('grant_type'))
      if (parsed.nonce !== 'school-nonce') {
        seen.nonceChallenges += 1
        return json(400, { error: 'use_dpop_nonce' }, { 'dpop-nonce': 'school-nonce' })
      }
      if (holdToken) await holdToken(form)
      const bound = mismatch ? 'x'.repeat(43) : jktOf(jwk)
      const access = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ cnf: { jkt: bound } })}.${Buffer.from('signature').toString('base64url')}`
      const idInput = `${encode({ alg: 'RS256', kid })}.${encode({ iss: origin, aud: clientId, sub: 'ustc:student', name: '张三', nonce: new URL(authorizationURL).searchParams.get('nonce'), exp: Math.floor(Date.now() / 1000) + 600, ...idClaims })}`
      const idToken = `${idInput}.${sign('RSA-SHA256', Buffer.from(idInput), rsa.privateKey).toString('base64url')}`
      return json(200, { access_token: access, token_type: 'DPoP', expires_in: 3600, refresh_token: `refresh-${seen.tokens.length}`, id_token: idToken })
    }
    if (url.pathname === '/ai/api/v1/bootstrap') {
      const [header, claims, signature] = (request.headers.dpop ?? '').split('.')
      const jwk = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).jwk
      const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))
      seen.resources.push({ authorization: request.headers.authorization, ath: parsed.ath, htu: parsed.htu, jkt: jktOf(jwk) })
      assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
      assert.match(request.headers.authorization, /^DPoP /)
      assert.equal(parsed.ath, createHash('sha256').update(request.headers.authorization.slice(5)).digest('base64url'))
      if (unauthorized) { unauthorized = false; return json(401, { error: 'invalid_token' }) }
      return json(200, { remote: {} })
    }
    response.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const issuer = `http://127.0.0.1:${server.address().port}`
  const services = secureServices()
  const reopen = () => {
    const session = new SchoolSession({
      registration: { issuer, clientId, scopes: ['openid', 'profile', 'offline_access'], ...registration },
      services: () => services, openExternal: async url => { authorizationURL = url }, directory, allowInsecure: true, callbackPort, now, fetch, onChange, onAttempt,
    })
    t.after(() => session.dispose())
    return session
  }
  return { session: reopen(), reopen, seen, issuer, directory, services, get authorizationURL() { return authorizationURL } }
}

async function callbackUrl(fixture, state) {
  const target = new URL(fixture.authorizationURL)
  assert.equal(target.searchParams.get('code_challenge_method'), 'S256')
  assert.match(target.searchParams.get('dpop_jkt'), /^[A-Za-z0-9_-]{43}$/)
  assert.equal(target.searchParams.get('client_id'), 'desktop-client')
  const callback = new URL(target.searchParams.get('redirect_uri'))
  callback.searchParams.set('code', 'authorization-code')
  callback.searchParams.set('state', state ?? target.searchParams.get('state'))
  callback.searchParams.set('iss', fixture.issuer)
  return callback
}

test('the plugin signs in with DPoP, keeps the session and refreshes once on 401', async t => {
  const fixture = await school(t, { unauthorizedOnce: true })
  await fixture.session.begin()
  assert.equal((await fetch(await callbackUrl(fixture))).status, 200)
  assert.deepEqual(fixture.session.snapshot, { signedIn: true, name: '张三' })
  assert.deepEqual(fixture.seen.tokens, ['authorization_code', 'authorization_code'], 'the nonce challenge is answered with a second exchange')
  assert.ok(fixture.seen.nonceChallenges >= 1, 'the token endpoint nonce challenge is answered')

  const response = await fixture.session.authorizedFetch(`${fixture.issuer}/ai/api/v1/bootstrap`)
  assert.equal(response.status, 200)
  assert.deepEqual(fixture.seen.tokens, ['authorization_code', 'authorization_code', 'refresh_token'], 'a 401 refreshes once')
  assert.equal(fixture.seen.resources.length, 2)
  assert.equal(fixture.seen.resources[0].htu, `${fixture.issuer}/ai/api/v1/bootstrap`)

  const restored = new SchoolSession({
    registration: { issuer: fixture.issuer, clientId: 'desktop-client', scopes: ['openid'] },
    services: () => fixture.services, openExternal: async () => {}, directory: fixture.directory, allowInsecure: true,
  })
  assert.deepEqual(await restored.load(), { signedIn: true, name: '张三' })

  await fixture.session.signOut()
  assert.deepEqual(fixture.session.snapshot, { signedIn: false })
  assert.equal(fixture.seen.revoked, 1)
  assert.deepEqual(await readdir(fixture.directory), [], 'the sealed session is removed')
})

test('a token bound to another key and a foreign callback state are refused', async t => {
  const mismatch = await school(t, { mismatch: true })
  await mismatch.session.begin()
  assert.equal((await fetch(await callbackUrl(mismatch))).status, 400)
  assert.deepEqual(mismatch.session.snapshot, { signedIn: false })

  const fixture = await school(t)
  await fixture.session.begin()
  assert.equal((await fetch(await callbackUrl(fixture, 'someone-elses-state'))).status, 400)
  assert.deepEqual(fixture.session.snapshot, { signedIn: false })
  assert.equal((await fixture.session.authorizedFetch(`${fixture.issuer}/ai/api/v1/bootstrap`).catch(error => error.code)), 'login-required')
})

test('a configured callback port is used verbatim and an occupied one is refused', async t => {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))

  const fixture = await school(t, { callbackPort: port })
  await fixture.session.begin()
  assert.equal(new URL(fixture.authorizationURL).searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/oauth/callback`)
  assert.equal((await fetch(await callbackUrl(fixture))).status, 200)
  assert.deepEqual(fixture.session.snapshot, { signedIn: true, name: '张三' })

  const blocker = createServer()
  await new Promise(resolve => blocker.listen(port, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => blocker.close(resolve)))
  const occupied = await school(t, { callbackPort: port })
  await assert.rejects(occupied.session.begin(), { code: 'callback-unavailable' })
  await assert.rejects(school(t, { callbackPort: 70000 }).then(({ session }) => session.begin()), { code: 'invalid-configuration' })
})

test('signing out during an in-flight refresh or login callback stays signed out after restart', async t => {
  const deferred = () => { let release; return { promise: new Promise(resolve => { release = resolve }), resolve: () => release() } }
  const waitFor = async (predicate, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (predicate()) return
      if (Date.now() > deadline) throw new Error('timed out')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  const reopened = fixture => new SchoolSession({
    registration: { issuer: fixture.issuer, clientId: 'desktop-client', scopes: ['openid'] },
    services: () => fixture.services, openExternal: async () => {}, directory: fixture.directory, allowInsecure: true,
  })

  const refreshGate = deferred()
  const refreshing = await school(t, { unauthorizedOnce: true, holdToken: form => (form.get('grant_type') === 'refresh_token' ? refreshGate.promise : undefined) })
  await refreshing.session.begin()
  assert.equal((await fetch(await callbackUrl(refreshing))).status, 200)
  const pending = assert.rejects(refreshing.session.authorizedFetch(`${refreshing.issuer}/ai/api/v1/bootstrap`), { code: 'login-required' })
  await waitFor(() => refreshing.seen.tokens.includes('refresh_token'))
  await refreshing.session.signOut()
  refreshGate.resolve()
  await pending
  assert.deepEqual(refreshing.session.snapshot, { signedIn: false })
  assert.deepEqual(await readdir(refreshing.directory), [], 'the delayed refresh wrote nothing back')
  assert.deepEqual(await reopened(refreshing).load(), { signedIn: false })

  const callbackGate = deferred()
  const signingIn = await school(t, { holdToken: () => callbackGate.promise })
  await signingIn.session.begin()
  const callback = fetch(await callbackUrl(signingIn))
  await waitFor(() => signingIn.seen.tokens.length >= 2)
  await signingIn.session.signOut()
  callbackGate.resolve()
  assert.equal((await callback).status, 400)
  assert.deepEqual(signingIn.session.snapshot, { signedIn: false })
  assert.deepEqual(await readdir(signingIn.directory), [], 'the delayed callback wrote nothing back')
  assert.deepEqual(await reopened(signingIn).load(), { signedIn: false })
})

test('the authorize request carries the registered resource and never prompt or max_age', async t => {
  const fixture = await school(t, { registration: { resource: 'claude-bootstrap-resource' } })
  await fixture.session.begin()
  const target = new URL(fixture.authorizationURL)
  assert.equal(target.searchParams.get('resource'), 'claude-bootstrap-resource')
  assert.equal(target.searchParams.get('prompt'), null)
  assert.equal(target.searchParams.get('max_age'), null)
  assert.equal(target.searchParams.get('scope'), 'openid profile offline_access')
  assert.equal(target.searchParams.get('dpop_jkt')?.length, 43)
})

test('a registered app-link callback is completed by pasting the browser link back', async t => {
  const redirectUri = 'https://tokenworks.example/tokenworks/app/oauth/callback'
  const rejected = await school(t, { registration: { redirectUri } })
  assert.equal((await rejected.session.begin()).manual, true)
  assert.equal(new URL(rejected.authorizationURL).searchParams.get('redirect_uri'), redirectUri)
  const stale = await callbackUrl(rejected)
  await assert.rejects(rejected.session.complete(`${redirectUri}?code=x&state=someone-elses&iss=${rejected.issuer}`), { code: 'login-failed' })
  await assert.rejects(rejected.session.complete(stale.href), { code: 'login-failed' }, 'a wrong state voids the pending login')

  const fixture = await school(t, { registration: { redirectUri } })
  await fixture.session.begin()
  const good = await callbackUrl(fixture)
  await assert.rejects(fixture.session.complete(`${good.href}&code=duplicate`), { code: 'login-failed' })
  await assert.rejects(fixture.session.complete('https://evil.example/tokenworks/app/oauth/callback?code=x'), { code: 'login-failed' })
  await fixture.session.complete(good.href)
  assert.deepEqual(fixture.session.snapshot, { signedIn: true, name: '张三' })
  await assert.rejects(fixture.session.complete(good.href), { code: 'login-failed' }, 'a callback is single use')
})

test('a clock offset is corrected once and revocation stays a plain form post', async t => {
  let offset = 10 * 60_000
  const fixture = await school(t, { now: () => Date.now() - offset })
  await fixture.session.begin()
  assert.equal((await fetch(await callbackUrl(fixture))).status, 200)
  assert.deepEqual(fixture.session.snapshot, { signedIn: true, name: '张三' })
  assert.ok(Math.abs(fixture.session.now() - Date.now()) < 2000)
  offset = 0
  await fixture.session.authorizedFetch(`${fixture.issuer}/ai/api/v1/bootstrap`)
  assert.ok(Math.abs(fixture.session.now() - Date.now()) < 2000, 'a corrected local clock clears the saved skew')
  await fixture.session.signOut()
  assert.equal(fixture.seen.revoked, 1)
  assert.equal(fixture.seen.revokeDpop, undefined, 'revocation carries no DPoP proof')
})

test('a session stored for another client or by an older build is refused without implicit deletion', async t => {
  const fixture = await school(t)
  const seal = value => fixture.services.secureStorageEncrypt(Buffer.from(JSON.stringify(value)).toString('base64'))
  const record = (registration) => ({
    refreshToken: 'refresh-1', dpop: { jkt: 'x'.repeat(43), sealed: Buffer.from('sealed').toString('base64') },
    account: { sub: 'ustc:student', name: '张三' }, ...(registration === undefined ? {} : { registration }),
  })
  const reopen = registration => new SchoolSession({
    registration: { issuer: fixture.issuer, clientId: 'desktop-client', scopes: ['openid'], ...registration },
    services: () => fixture.services, openExternal: async () => {}, directory: fixture.directory, allowInsecure: true,
  })
  const file = join(fixture.directory, 'school-session.json')

  await writeFile(file, await seal(record({ issuer: fixture.issuer, clientId: 'desktop-client', resource: null })))
  assert.deepEqual(await reopen().load(), { signedIn: true, name: '张三' }, 'the same registration restores the session')

  for (const registration of [{ issuer: fixture.issuer, clientId: 'tokenworks', resource: null }, undefined]) {
    const original = await seal(record(registration))
    await writeFile(file, original)
    await assert.rejects(reopen().load(), { code: 'login-record-mismatch' })
    assert.equal(await readFile(file, 'utf8'), original)
  }
})

const manual = { redirectUri: 'https://tokenworks.example/callback' }
async function signIn(fixture) {
  await fixture.session.begin()
  await fixture.session.complete((await callbackUrl(fixture)).href)
}

test('a duplicate loopback callback parameter leaves the original listener usable', async t => {
  const fixture = await school(t)
  await fixture.session.begin()
  const callback = await callbackUrl(fixture)
  assert.equal((await fetch(`${callback}&state=duplicate`)).status, 400)
  assert.equal(fixture.session.attempt.mode, 'loopback')
  assert.equal((await fetch(callback)).status, 200)
  assert.equal(fixture.session.attempt, undefined)
})

test('superseded attempts cannot open a browser, publish account state, or cancel the new login', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let requests = 0
  let changes = 0
  const fixture = await school(t, { registration: manual, onAttempt: () => changes++, fetch: async (url, init) => {
    if (!requests++) { started.resolve(); await release.promise }
    return fetch(url, init)
  } })
  const first = assert.rejects(fixture.session.begin(), { code: 'login-required' })
  await started.promise
  const login = await fixture.session.begin()
  const target = fixture.authorizationURL
  assert.deepEqual(fixture.session.attempt, { mode: 'manual', expiresAt: login.expiresAt })
  release.resolve()
  await first
  await fixture.session.reopen()
  assert.equal(fixture.authorizationURL, target)
  await fixture.session.complete((await callbackUrl(fixture)).href)
  assert.equal(changes, 2)
  assert.equal(fixture.session.attempt, undefined)

  const encrypting = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const encrypt = fixture.services.secureStorageEncrypt
  fixture.services.secureStorageEncrypt = async value => { encrypting.resolve(); await finish.promise; return encrypt(value) }
  const next = assert.rejects(fixture.session.begin(), { code: 'login-required' })
  await encrypting.promise
  await fixture.session.signOut()
  finish.resolve()
  await next
  assert.equal(fixture.authorizationURL, target)
  assert.equal(fixture.session.attempt, undefined)
})

test('login changes compare subjects even if the display name stays the same; ID token audience and time are validated', async t => {
  const snapshots = []
  const claims = { aud: ['desktop-client', 'other'] }
  const fixture = await school(t, { registration: manual, claims, onChange: next => snapshots.push(next) })
  await assert.rejects(signIn(fixture), { code: 'login-failed' })
  claims.azp = 'desktop-client'
  claims.nbf = Math.floor(Date.now() / 1000) + 600
  await assert.rejects(signIn(fixture), { code: 'login-failed' })
  delete claims.nbf
  await signIn(fixture)
  claims.sub = 'ustc:another'
  await signIn(fixture)
  assert.deepEqual(snapshots, [{ signedIn: true, name: '张三' }, { signedIn: true, name: '张三' }])
})

test('sign-out clears memory even on disk failure, and a later reset removes only the school record', async t => {
  const fixture = await school(t, { registration: manual, fetch: (url, init) => url.endsWith('/revoke') ? Response.json({}, { status: 503 }) : fetch(url, init) })
  await signIn(fixture)
  const file = join(fixture.directory, 'school-session.json')
  const sealed = await readFile(file)
  await rm(file)
  await mkdir(file)
  const clearing = fixture.session.signOut()
  assert.equal(fixture.session.snapshot.signedIn, false)
  await assert.rejects(clearing, { code: 'login-cleanup-failed' })
  await rm(file, { recursive: true })
  await writeFile(file, sealed)
  await writeFile(join(fixture.directory, 'pairing.key'), 'keep')
  await fixture.session.reset()
  assert.deepEqual(await readdir(fixture.directory), ['pairing.key'])
  await signIn(fixture)
  assert.deepEqual(await fixture.session.signOut(), { revocation: 'remote-unavailable' })
})

test('offline and rate-limited refresh preserve the session; invalid_grant clears memory and disk before returning', async t => {
  let failure
  const snapshots = []
  const fixture = await school(t, { registration: manual, unauthorizedOnce: true, onChange: next => snapshots.push(next), fetch: (url, init) => {
    if (init.body?.get?.('grant_type') === 'refresh_token') return failure()
    return fetch(url, init)
  } })
  await signIn(fixture)
  const resource = `${fixture.issuer}/ai/api/v1/bootstrap`
  for (const [send, error] of [
    [() => { throw new TypeError('offline') }, { code: 'network' }],
    [() => Response.json({}, { status: 503 }), { code: 'remote-unavailable' }],
    [() => Response.json({}, { status: 429, headers: { 'retry-after': '4' } }), { code: 'rate-limited', retryAfterMs: 4000 }],
  ]) {
    failure = send
    await assert.rejects(fixture.session.authorizedFetch(resource), error)
    assert.equal(fixture.session.snapshot.signedIn, true)
  }
  failure = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  await assert.rejects(fixture.session.authorizedFetch(resource), { code: 'login-expired' })
  assert.deepEqual(snapshots.at(-1), { signedIn: false })
  assert.deepEqual(await readdir(fixture.directory), [])
  await signIn(fixture)
  assert.equal(fixture.session.snapshot.signedIn, true)
})

test('aborting one request while refreshing leaves the other waiter and rotated credentials intact', async t => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const fixture = await school(t, { registration: manual, unauthorizedOnce: true, holdToken: form => {
    if (form.get('grant_type') === 'refresh_token') { started.resolve(); return finish.promise }
  } })
  await signIn(fixture)
  const resource = `${fixture.issuer}/ai/api/v1/bootstrap`
  await assert.rejects(fixture.session.authorizedFetch(resource, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(fixture.seen.resources.length, 0)
  const stop = new AbortController()
  const first = fixture.session.authorizedFetch(resource, { signal: stop.signal })
  await started.promise
  const second = fixture.session.authorizedFetch(resource)
  stop.abort()
  await assert.rejects(first, { name: 'AbortError' })
  finish.resolve()
  assert.equal((await second).status, 200)
  assert.equal(fixture.seen.tokens.filter(type => type === 'refresh_token').length, 1)
})

test('bounded OIDC responses distinguish transport, document and token failures', async t => {
  let intercept
  const fixture = await school(t, { registration: manual, fetch: (url, init) => intercept(url) ?? fetch(url, init) })
  const oversized = 'x'.repeat(1024 * 1024)
  for (const [path, response, code] of [
    ['/openid-configuration', () => Response.json({ oversized }), 'invalid-response'],
    ['/token', () => Response.json({ oversized }), 'invalid-response'],
    ['/token', () => Response.json({ access_token: 'x', token_type: 'DPoP', expires_in: -1 }), 'invalid-response'],
    ['/token', () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('interrupted')) } })), 'network'],
    ['/jwks', () => Response.json({ keys: {} }), 'invalid-response'],
    ['/jwks', () => Response.json({ keys: [] }, { status: 503 }), 'remote-unavailable'],
    ['/jwks', () => { throw new DOMException('Timed out', 'TimeoutError') }, 'network'],
  ]) {
    intercept = url => url.endsWith(path) ? response() : undefined
    await assert.rejects(signIn(fixture), { code })
    assert.equal(fixture.session.snapshot.signedIn, false)
  }
})

test('late and locked credential services retry, while damaged records can be reset without loading', async t => {
  const fixture = await school(t, { registration: manual })
  await signIn(fixture)
  let services
  const config = { loginClient: 'host', issuer: fixture.issuer, clientId: 'desktop-client', development: true, dataDirectory: fixture.directory }
  const ctx = { get: name => name === 'desktopServices' ? services : undefined }
  const holder = schoolSession(ctx, config)
  await assert.rejects(holder.ready(), { code: 'desktop-services-missing' })
  services = { ...fixture.services, async secureStorageStatus() { return { available: true, backend: 'basic_text' } } }
  await assert.rejects(holder.ready(), { code: 'secret-store-unavailable' })
  services = fixture.services
  assert.equal((await holder.ready()).snapshot.signedIn, true)
  await holder.dispose()
  const next = schoolSession(ctx, config)
  services = secureServices()
  await assert.rejects(next.ready(), { code: 'login-record-invalid' })
  await next.reset()
  assert.equal((await next.ready()).snapshot.signedIn, false)
  assert.deepEqual(await readdir(fixture.directory), [])
  await next.dispose()
})

test('an old account proof finishing after re-login never overwrites the current signing key', async t => {
  const claims = {}
  const fixture = await school(t, { registration: manual, claims })
  await signIn(fixture)
  const previous = new URL(fixture.authorizationURL).searchParams.get('dpop_jkt')
  fixture.session = fixture.reopen()
  await fixture.session.load()
  const restoring = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const decrypt = fixture.services.secureStorageDecrypt
  fixture.services.secureStorageDecrypt = async sealed => { restoring.resolve(); await finish.promise; return decrypt(sealed) }
  const resource = `${fixture.issuer}/ai/api/v1/bootstrap`
  const pending = assert.rejects(fixture.session.authorizedFetch(resource), { code: 'login-required' })
  await restoring.promise
  await fixture.session.signOut()
  claims.sub = 'ustc:new'
  await signIn(fixture)
  const current = new URL(fixture.authorizationURL).searchParams.get('dpop_jkt')
  assert.notEqual(previous, current)
  finish.resolve()
  await pending
  await new Promise(resolve => setImmediate(resolve))
  await fixture.session.authorizedFetch(resource)
  assert.equal(fixture.seen.resources.at(-1).jkt, current)
})

test('an expired manual login cannot be reopened, completed or replace a later login', async t => {
  let now = Date.now()
  const fixture = await school(t, { registration: manual, now: () => now })
  const login = await fixture.session.begin()
  const callback = await callbackUrl(fixture)
  now = login.expiresAt
  assert.equal(fixture.session.attempt, undefined)
  await assert.rejects(fixture.session.reopen(), { code: 'login-failed' })
  await assert.rejects(fixture.session.complete(callback.href), { code: 'login-failed' })
  assert.equal(fixture.seen.tokens.length, 0)
  await signIn(fixture)
  assert.equal(fixture.session.snapshot.signedIn, true)
})
