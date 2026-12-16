// 学校登录：系统浏览器 + PKCE + DPoP。访问令牌只在内存中，刷新令牌和证明密钥由系统凭据存储保护。
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DpopProof, dpopNonce, resourceNonceChallenge, validDpopBinding } from './dpop.js'
import { waitFor } from './http.js'
import { fail, LoginProvider } from './oidc.js'
import { seal, unseal, writeSealed } from './storage.js'

const CALLBACK_PATH = '/oauth/callback'
const FLOW_TTL_MS = 10 * 60 * 1000
const REFRESH_MARGIN_MS = 60_000
const random = length => randomBytes(length).toString('base64url')

export class SchoolSession {
  #registration
  #services
  #openExternal
  #file
  #fetch
  #now
  #allowInsecure
  #onChange
  #onAttempt
  #provider
  #loaded = false
  #loading
  #disposed = false
  #account
  #attempt
  #writes = Promise.resolve()
  #callbackPort
  #manualRedirect
  snapshot = { signedIn: false }

  constructor({ registration, services, openExternal, directory, callbackPort = 0, fetch = globalThis.fetch, now = Date.now,
    allowInsecure = false, onChange = () => {}, onAttempt = () => {} }) {
    if (!Number.isInteger(callbackPort) || callbackPort < 0 || callbackPort > 65535) throw fail('invalid-configuration')
    if (registration.redirectUri !== undefined) {
      let url
      try { url = new URL(registration.redirectUri) } catch { throw fail('invalid-configuration') }
      if ((url.protocol !== 'https:' && !(allowInsecure && url.protocol === 'http:')) || url.username || url.password || url.hash || url.search) {
        throw fail('invalid-configuration')
      }
      this.#manualRedirect = url.toString()
    }
    if (registration.resource !== undefined && (typeof registration.resource !== 'string' || !registration.resource || registration.resource.length > 256)) {
      throw fail('invalid-configuration')
    }
    this.#callbackPort = callbackPort
    this.#registration = registration
    this.#services = services
    this.#openExternal = openExternal
    this.#file = join(directory, 'school-session.json')
    this.#fetch = fetch
    this.#now = now
    this.#allowInsecure = allowInsecure
    this.#onChange = onChange
    this.#onAttempt = onAttempt
    this.#provider = new LoginProvider({ registration, fetch, now, allowInsecure })
  }

  get now() { return this.#provider.clock }

  get attempt() {
    const attempt = this.#attempt
    if (!attempt?.target || attempt.done || attempt.expiresAt <= this.#now()) return undefined
    return { mode: attempt.server ? 'loopback' : 'manual', expiresAt: attempt.expiresAt }
  }

  #active() {
    if (this.#disposed) throw fail('login-required')
  }

  async load() {
    this.#active()
    if (!this.#loaded) {
      this.#loading ??= this.#read().then(record => {
        // 退出、显式重置和成功登录都会设置 loaded，旧读取不能再发布。
        if (!this.#loaded && !this.#disposed) this.#replace(record)
      }).finally(() => { this.#loading = undefined })
      await this.#loading
      this.#active()
    }
    return this.snapshot
  }

  #registrationKey() {
    return { issuer: this.#registration.issuer, clientId: this.#registration.clientId, resource: this.#registration.resource ?? null }
  }

  // 登记（含 issuer）在本实例中不可变；换号比较 sub，而非可重复的姓名。
  #replace(record, proof = undefined, access = undefined) {
    const previous = this.#account
    this.#loaded = true
    this.#account = record ? { record, proof, access, controller: new AbortController() } : undefined
    previous?.controller.abort(fail('login-required'))
    const next = record ? { signedIn: true, name: record.account.name } : { signedIn: false }
    const changed = previous?.record.account.sub !== record?.account.sub || this.snapshot.name !== next.name
    this.snapshot = next
    if (changed) this.#onChange(next)
  }

  async #read() {
    let sealed
    try { sealed = await readFile(this.#file, 'utf8') } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw fail('identity-unavailable')
    }
    const record = await unseal(this.#services(), sealed, plain => JSON.parse(plain.toString('utf8')))
    if (typeof record?.refreshToken !== 'string' || !validDpopBinding(record.dpop)
      || typeof record.account?.sub !== 'string' || !record.account.sub || typeof record.account.name !== 'string') throw fail('login-record-invalid')
    const key = this.#registrationKey()
    const stored = record.registration
    if (stored?.issuer !== key.issuer || stored?.clientId !== key.clientId || (stored?.resource ?? null) !== key.resource) throw fail('login-record-mismatch')
    return record
  }

  #serialize(operation) {
    const run = this.#writes.then(operation)
    this.#writes = run.catch(() => {})
    return run
  }

  async #save(record, signal, commit) {
    signal.throwIfAborted()
    const sealed = await seal(this.#services(), Buffer.from(JSON.stringify({ ...record, registration: this.#registrationKey() })))
    signal.throwIfAborted()
    await this.#serialize(async () => {
      await writeSealed(this.#file, sealed, signal)
      signal.throwIfAborted()
      commit()
    })
  }

  #removeRecord() {
    return this.#serialize(async () => {
      try { await rm(this.#file, { force: true }) } catch { throw fail('login-cleanup-failed') }
    })
  }

  /** 初始化、等待回调、换令牌共用一次尝试的生命周期，和已登录账号的刷新分开管理。 */
  async begin() {
    this.#active()
    const closing = this.cancel()
    const attempt = { controller: new AbortController(), done: false }
    const { signal } = attempt.controller
    this.#attempt = attempt
    try {
      await closing
      signal.throwIfAborted()
      const discovery = await this.#provider.discover(signal)
      signal.throwIfAborted()
      if (typeof this.#openExternal !== 'function') throw fail('browser-unavailable')
      const proof = await DpopProof.create(this.#services(), { allowInsecure: this.#allowInsecure })
      signal.throwIfAborted()
      const redirectURI = this.#manualRedirect ?? await this.#listen(attempt)
      signal.throwIfAborted()
      const state = random(32)
      const nonce = random(32)
      const verifier = random(48)
      const target = new URL(discovery.authorizationEndpoint)
      const parameters = {
        client_id: this.#registration.clientId, redirect_uri: redirectURI, response_type: 'code',
        scope: this.#registration.scopes.join(' '), state, nonce,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        dpop_jkt: proof.binding.jkt,
      }
      if (this.#registration.resource !== undefined) parameters.resource = this.#registration.resource
      for (const [key, value] of Object.entries(parameters)) target.searchParams.set(key, value)
      Object.assign(attempt, { discovery, state, nonce, verifier, redirectURI, proof, target: target.href, expiresAt: this.#now() + FLOW_TTL_MS })
      attempt.timer = setTimeout(() => {
        if (this.#attempt === attempt && !attempt.done) void this.cancel()
      }, FLOW_TTL_MS)
      attempt.timer.unref()
      this.#onAttempt()
      await this.reopen()
      signal.throwIfAborted()
      return { loginId: random(24), expiresAt: attempt.expiresAt, manual: !attempt.server }
    } catch (error) {
      if (this.#attempt === attempt) await this.cancel()
      throw error
    }
  }

  async #listen(attempt) {
    const server = createServer((request, response) => { void this.#callback(attempt, request, response) })
    server.requestTimeout = 10_000
    server.headersTimeout = 10_000
    server.maxHeadersCount = 32
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: '127.0.0.1', port: this.#callbackPort, exclusive: true }, resolve)
      })
    } catch { throw fail('callback-unavailable') }
    server.unref()
    if (attempt.controller.signal.aborted) {
      server.close()
      attempt.controller.signal.throwIfAborted()
    }
    attempt.server = server
    return `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`
  }

  async reopen() {
    const attempt = this.#attempt
    if (!this.attempt) throw fail('login-failed')
    try { await this.#openExternal(attempt.target) } catch { throw fail('browser-unavailable') }
    attempt.controller.signal.throwIfAborted()
  }

  async cancel() {
    const attempt = this.#attempt
    if (!attempt) return
    this.#attempt = undefined
    attempt.controller.abort(fail('login-required'))
    clearTimeout(attempt.timer)
    if (attempt.target && !attempt.done) this.#onAttempt()
    // 已消费的回调仍要给浏览器答复，由 #callback 在答复后关闭连接。
    if (attempt.server && !attempt.done) {
      await new Promise(resolve => { attempt.server.close(resolve); attempt.server.closeAllConnections() })
    }
  }

  async complete(raw) {
    const attempt = this.#attempt
    let requested
    try { requested = new URL(String(raw)) } catch { throw fail('login-failed') }
    if (!this.#manualRedirect || !attempt?.target || !this.#matches(attempt, requested)) throw fail('login-failed')
    await this.#accept(attempt, requested)
  }

  #matches(attempt, requested) {
    const registered = new URL(attempt.redirectURI)
    return requested.origin === registered.origin && requested.pathname === registered.pathname && !requested.username && !requested.password && !requested.hash
  }

  async #callback(attempt, request, response) {
    let success = false
    try {
      const requested = new URL(request.url, attempt.redirectURI)
      if (request.method === 'GET' && this.#matches(attempt, requested)) {
        await this.#accept(attempt, requested)
        success = true
      }
    } catch { /* 回环页面只显示固定文案，不回显学校或用户提供的数据。 */ }
    if (!response.destroyed) {
      response.writeHead(success ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
      const text = success ? '登录已完成，可以关闭此页面回到词元工坊。' : '登录没有完成，请回到词元工坊重试。'
      response.end(`<!doctype html><meta charset="utf-8"><title>TokenWorks</title><p>${text}</p>`)
    }
    if (attempt.done) attempt.server.close()
  }

  async #accept(attempt, requested) {
    const params = requested.searchParams
    if (attempt !== this.#attempt || attempt.done || ['code', 'state', 'iss', 'error', 'error_description'].some(name => params.getAll(name).length > 1)) {
      throw fail('login-failed')
    }
    attempt.done = true
    clearTimeout(attempt.timer)
    this.#onAttempt()
    try {
      const { discovery, proof, controller: { signal } } = attempt
      const iss = params.get('iss')
      const code = params.get('code')
      if (this.#now() >= attempt.expiresAt || params.get('state') !== attempt.state || params.has('error') || !code
        || (iss === null ? discovery.requireResponseIssuer : iss !== discovery.issuer)) throw fail('login-failed')
      const token = await this.#provider.token({
        grant_type: 'authorization_code', code, redirect_uri: attempt.redirectURI, code_verifier: attempt.verifier,
      }, proof, signal)
      const account = await this.#provider.verifyIdToken(token.idToken, attempt.nonce, discovery, signal)
      const record = { refreshToken: token.refreshToken ?? '', dpop: proof.binding, account }
      await this.#save(record, signal, () => this.#replace(record, proof, token.access))
    } finally {
      if (this.#attempt === attempt) this.#attempt = undefined
    }
  }

  async #restore(account) {
    const { record, controller: { signal } } = account
    const proof = await DpopProof.restore(record.dpop, this.#services(), { allowInsecure: this.#allowInsecure })
    signal.throwIfAborted()
    account.proof = proof
    return proof
  }

  async #refresh(account) {
    const { record, proof, controller: { signal } } = account
    let token
    try {
      if (!record.refreshToken) throw fail('login-expired')
      token = await this.#provider.token({ grant_type: 'refresh_token', refresh_token: record.refreshToken }, proof, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'login-expired') {
        this.#replace(undefined)
        await this.#removeRecord()
      }
      throw error
    }
    const next = { ...record, refreshToken: token.refreshToken ?? record.refreshToken }
    await this.#save(next, signal, () => {
      account.record = next
      account.access = token.access
    })
    return token.access
  }

  #access(account, caller) {
    caller?.throwIfAborted()
    account.controller.signal.throwIfAborted()
    if (account.access && account.access.expiresAt - REFRESH_MARGIN_MS > this.now()) return account.access
    account.refreshing ??= this.#refresh(account).finally(() => { account.refreshing = undefined })
    // 失效刷新需先完成本地清理，再把 login-expired 或清理错误交给调用方。
    return waitFor(account.refreshing, caller)
  }

  /** 带证明的资源访问。每次请求绑定初始账号，不能在 401 或 nonce 挑战后借用另一账号重发。 */
  async authorizedFetch(url, init = {}) {
    init.signal?.throwIfAborted()
    if (!this.#loaded) await waitFor(this.load(), init.signal)
    const account = this.#account
    if (!account) throw fail('login-required')
    const lifecycle = account.controller.signal
    const signal = init.signal ? AbortSignal.any([init.signal, lifecycle]) : lifecycle
    signal.throwIfAborted()
    if (!account.proof) {
      account.restoring ??= this.#restore(account).finally(() => { account.restoring = undefined })
      await waitFor(account.restoring, signal)
    }
    let access = await this.#access(account, init.signal)
    const send = async () => {
      signal.throwIfAborted()
      const response = await account.proof.request(this.#fetch, this.now, url, { ...init, signal }, access.token)
      signal.throwIfAborted()
      this.#provider.observeDate(response)
      return response
    }
    let response = await send()
    const replayable = init.body == null || typeof init.body === 'string' || init.body instanceof URLSearchParams
    if (replayable && resourceNonceChallenge(response) && dpopNonce(response)) {
      await response.body?.cancel().catch(() => {})
      response = await send()
    }
    if (replayable && response.status === 401 && account.record.refreshToken) {
      await response.body?.cancel().catch(() => {})
      if (account.access === access) account.access = undefined
      access = await this.#access(account, init.signal)
      response = await send()
    }
    return response
  }

  async reset() {
    this.#active()
    const closing = this.cancel()
    this.#replace(undefined)
    await Promise.all([closing, this.#removeRecord()])
  }

  async signOut() {
    const refreshToken = this.#account?.record.refreshToken
    const clearing = this.reset()
    const revocation = refreshToken ? this.#provider.revoke(refreshToken) : {}
    await clearing
    return revocation
  }

  async dispose() {
    this.#disposed = true
    const closing = this.cancel()
    this.#account?.controller.abort(fail('login-required'))
    this.#account = undefined
    await Promise.all([closing, this.#writes])
  }
}
