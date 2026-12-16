import { createPublicKey, verify } from 'node:crypto'
import { decodeBase64url } from '../util.js'
import { dpopNonce } from './dpop.js'
import { readJSON, retryAfter } from './http.js'

const REQUEST_TIMEOUT_MS = 20_000
export const fail = (code, status) => Object.assign(new Error(code), { code, ...(status === undefined ? {} : { status }) })

function decode(segment) {
  try { return JSON.parse(decodeBase64url(segment).toString('utf8')) } catch { return undefined }
}

function checkIdToken(raw, keys, discovery, clientId, nonce, seconds) {
  const [head, body, signature, extra] = raw.split('.')
  const header = decode(head)
  if (extra !== undefined || header?.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit !== undefined) throw fail('login-failed')
  const candidates = keys.filter(key => key?.kid === header.kid && key.kty === 'RSA' && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256'))
  if (candidates.length !== 1) throw fail('login-failed')
  const bytes = decodeBase64url(signature)
  let key
  try { key = createPublicKey({ key: candidates[0], format: 'jwk' }) } catch { throw fail('invalid-response') }
  if (!bytes || !verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, bytes)) throw fail('login-failed')
  const claims = decode(body)
  const audience = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud]
  if (claims?.iss !== discovery.issuer || !audience.includes(clientId) || audience.some(id => typeof id !== 'string' || !id)
    || ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
    || typeof claims.sub !== 'string' || !claims.sub || claims.nonce !== nonce
    || !Number.isSafeInteger(claims.exp) || claims.exp <= seconds
    || (claims.iat !== undefined && (!Number.isSafeInteger(claims.iat) || claims.iat > seconds + 60 || claims.iat >= claims.exp))
    || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds))) throw fail('login-failed')
  return { sub: claims.sub, name: typeof claims.name === 'string' && claims.name ? claims.name : claims.sub }
}

/** 时钟校正只来自已配置的签发方；资源和设备凭据验证共用这个时钟。 */
export class LoginProvider {
  #fetch
  #now
  #allowInsecure
  #registration
  #discovery
  #skewMs = 0
  clock = () => this.#now() + this.#skewMs

  constructor({ registration, fetch, now, allowInsecure }) {
    this.#fetch = fetch
    this.#now = now
    this.#allowInsecure = allowInsecure
    this.#registration = registration
  }

  observeDate(response) {
    const header = response.headers.get('date')
    const server = header ? Date.parse(header) : NaN
    if (!Number.isFinite(server)) return false
    const skew = server - this.#now()
    const next = Math.abs(skew) <= 2000 ? 0 : skew
    if (next === this.#skewMs) return false
    this.#skewMs = next
    return true
  }

  async #json(send, signal) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response, body
    try {
      deadline.throwIfAborted()
      response = await send(deadline)
      body = await readJSON(response)
      deadline.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'invalid-configuration') throw error
      throw fail('network', response?.status)
    }
    if (response.status === 429 || response.status >= 500 || response.status === 408) {
      const error = fail(response.status === 429 ? 'rate-limited' : 'remote-unavailable', response.status)
      error.retryAfterMs = retryAfter(response, this.clock)
      throw error
    }
    if (response.ok && (typeof body !== 'object' || !body || Array.isArray(body))) throw fail('invalid-response', response.status)
    return { response, body }
  }

  async #get(url, signal) {
    const { response, body } = await this.#json(deadline => this.#fetch(url, {
      headers: { accept: 'application/json' }, redirect: 'error', signal: deadline,
    }), signal)
    if (!response.ok) throw fail('school-signin-unavailable', response.status)
    return body
  }

  async discover(signal) {
    signal?.throwIfAborted()
    if (this.#discovery) return this.#discovery
    const issuer = this.#registration.issuer
    const secure = value => {
      let url
      try { url = new URL(value) } catch { return false }
      return !url.username && !url.password && !url.hash && (url.protocol === 'https:' || (this.#allowInsecure && url.protocol === 'http:'))
    }
    if (!secure(issuer)) throw fail('invalid-configuration')
    const raw = await this.#get(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, signal)
    signal?.throwIfAborted()
    if (raw.issuer !== issuer || !secure(raw.authorization_endpoint) || !secure(raw.token_endpoint) || !secure(raw.jwks_uri)
      || (raw.dpop_signing_alg_values_supported !== undefined
        && (!Array.isArray(raw.dpop_signing_alg_values_supported) || !raw.dpop_signing_alg_values_supported.includes('ES256')))) {
      throw fail('school-signin-unavailable')
    }
    this.#discovery = {
      issuer, authorizationEndpoint: raw.authorization_endpoint, tokenEndpoint: raw.token_endpoint, jwksURI: raw.jwks_uri,
      revocationEndpoint: secure(raw.revocation_endpoint) ? raw.revocation_endpoint : undefined,
      requireResponseIssuer: raw.authorization_response_iss_parameter_supported === true,
    }
    return this.#discovery
  }

  async token(form, proof, signal) {
    const discovery = await this.discover(signal)
    const body = new URLSearchParams({ client_id: this.#registration.clientId, ...form })
    const send = deadline => proof.request(this.#fetch, this.clock, discovery.tokenEndpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body, redirect: 'error', signal: deadline,
    })
    // nonce 挑战和时钟校正各重发一次。只有刷新令牌明确失效才要求退出已有账号。
    let nonceResent = false
    let clockResent = false
    for (;;) {
      const { response, body: payload } = await this.#json(send, signal)
      const adjusted = this.observeDate(response)
      if (response.status === 400 && payload?.error === 'use_dpop_nonce' && dpopNonce(response) && !nonceResent) { nonceResent = true; continue }
      if (response.status === 400 && payload?.error === 'invalid_dpop_proof' && adjusted && !clockResent) { clockResent = true; continue }
      if (!response.ok) {
        if (form.grant_type === 'refresh_token' && (response.status === 400 || response.status === 401) && payload?.error === 'invalid_grant') {
          throw fail('login-expired', response.status)
        }
        throw fail('login-failed', response.status)
      }
      const lifetime = payload.expires_in === undefined ? 3600 : payload.expires_in
      if (typeof payload.access_token !== 'string' || typeof payload.token_type !== 'string' || payload.token_type.toLowerCase() !== 'dpop'
        || !Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > 365 * 86400
        || (payload.refresh_token !== undefined && (typeof payload.refresh_token !== 'string' || !payload.refresh_token))) throw fail('invalid-response')
      const segments = payload.access_token.split('.')
      if (segments.length !== 3 || !segments[0] || !segments[2] || decode(segments[1])?.cnf?.jkt !== proof.binding.jkt) throw fail('login-failed')
      return { access: { token: payload.access_token, expiresAt: this.clock() + lifetime * 1000 }, refreshToken: payload.refresh_token, idToken: payload.id_token }
    }
  }

  async verifyIdToken(raw, nonce, discovery, signal) {
    if (typeof raw !== 'string' || !raw) throw fail('invalid-response')
    const document = await this.#get(discovery.jwksURI, signal)
    if (!Array.isArray(document.keys)) throw fail('invalid-response')
    return checkIdToken(raw, document.keys, discovery, this.#registration.clientId, nonce, Math.floor(this.clock() / 1000))
  }

  async revoke(refreshToken) {
    const signal = AbortSignal.timeout(10_000)
    try {
      const { revocationEndpoint } = await this.discover(signal)
      if (!revocationEndpoint) return {}
      const response = await this.#fetch(revocationEndpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refreshToken, client_id: this.#registration.clientId }), redirect: 'error', signal,
      })
      await response.body?.cancel()
      if (response.ok) return {}
      return { revocation: response.status === 429 ? 'rate-limited' : response.status >= 500 ? 'remote-unavailable' : 'issuer-error' }
    } catch (error) {
      return { revocation: ['remote-unavailable', 'rate-limited'].includes(error?.code) ? error.code : 'network' }
    }
  }
}
