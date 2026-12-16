import { readJSON, retryAfter } from './login/http.js'

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost'])
const DEADLINE = 15_000
const LOGIN_ERRORS = new Set([
  'login-required', 'login-expired', 'login-failed', 'login-record-mismatch', 'login-record-invalid', 'login-cleanup-failed',
  'desktop-services-missing', 'identity-unavailable', 'secret-store-unavailable', 'invalid-configuration', 'invalid-response',
  'school-profile-missing', 'school-signin-unavailable', 'rate-limited', 'remote-unavailable',
])

export class ControllerError extends Error {
  constructor(code, stage, status) {
    super(code)
    this.code = code
    this.stage = stage
    this.status = status
  }
}

function serviceURL(value, development, status) {
  let url
  try { url = new URL(value) } catch { throw new ControllerError('invalid-configuration', 'bootstrap', status) }
  if (url.href !== `${url.origin}${url.pathname}` || (development
    ? url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)
    : url.protocol !== 'https:')) throw new ControllerError('invalid-configuration', 'bootstrap', status)
  return url
}

function deadline(signal) {
  const timeout = AbortSignal.timeout(DEADLINE)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function classify(stage, status, error) {
  if (stage === 'ticket' && ['token_not_bound', 'dpop_required'].includes(error)) return 'dpop-required'
  if (status === 401) return stage === 'hosts' ? 'relay-unauthorized' : 'login-required'
  if ((status === 403 || status === 404) && stage === 'ticket') return 'device-role-unavailable'
  if (status === 429) return 'rate-limited'
  if (status === 503 && stage !== 'hosts') return 'remote-unavailable'
  return stage === 'hosts' ? 'relay-error' : 'issuer-error'
}

export class IssuerClient {
  constructor({ bootstrapUrl, authorizedFetch, fetch = globalThis.fetch, development = false, userAgent, clientId, now = Date.now }) {
    this.bootstrap = serviceURL(bootstrapUrl, development)
    if (!this.bootstrap.pathname.endsWith('/bootstrap')) throw new ControllerError('invalid-configuration', 'bootstrap')
    this.authorizedFetch = authorizedFetch
    this.fetch = fetch
    this.development = development
    this.userAgent = userAgent
    this.clientId = clientId
    this.now = now
  }

  async call(stage, url, init, authorized) {
    init.signal?.throwIfAborted()
    const headers = new Headers(init.headers)
    headers.set('accept', 'application/json')
    if (this.userAgent) headers.set('user-agent', this.userAgent)
    const signal = deadline(init.signal)
    const request = { ...init, headers, signal, redirect: 'error', cache: 'no-store' }
    let response, body
    try {
      response = await (authorized ? this.authorizedFetch : this.fetch)(url.toString(), request)
      body = await readJSON(response)
    } catch (error) {
      init.signal?.throwIfAborted()
      // 在实际请求边界标注阶段；登录层无法判断正在请求下发配置还是换取票据。
      if (error instanceof ControllerError && error.stage === stage) throw error
      const code = LOGIN_ERRORS.has(error?.code) ? error.code
        : error?.code === 'oidc_dpop_required' ? 'dpop-required'
          : error?.code === 'oidc_login_required' ? 'login-required'
            : error?.code === 'oidc_authorized_origin_denied' ? 'invalid-configuration' : 'network'
      const failure = new ControllerError(code, stage, response?.status ?? error?.status)
      if (error?.retryAfterMs !== undefined) failure.retryAfterMs = error.retryAfterMs
      throw failure
    }
    if (!response.ok) {
      const failure = new ControllerError(classify(stage, response.status, body?.error), stage, response.status)
      if (response.status === 429 || response.status === 503) failure.retryAfterMs = retryAfter(response, this.now)
      if (failure.code === 'device-role-unavailable' || stage === 'ticket') {
        // 学校按 User-Agent 里的版本、登录用的客户端和令牌受众决定发不发票据；把公开事实带出去便于定位。
        const parts = []
        if (failure.code === 'device-role-unavailable') {
          parts.push(this.userAgent ? `本次请求的 User-Agent：${this.userAgent}` : '本次请求没有带 User-Agent（学校会按低版本处理，不下发角色）')
          if (this.clientId) parts.push(`登录用的客户端：${this.clientId}`)
        }
        parts.push(`学校返回：HTTP ${response.status}`)
        failure.detail = parts.join('；').slice(0, 300)
      }
      throw failure
    }
    if (body === undefined) throw new ControllerError('invalid-response', stage, response.status)
    return { body, status: response.status }
  }

  async remote(signal) {
    const { body, status } = await this.call('bootstrap', this.bootstrap, { signal }, true)
    if (!body?.remote) throw new ControllerError('remote-unavailable', 'bootstrap', status)
    const { relay_url: relayUrl, credential_issuer: issuer, credential_jwks_url: jwks } = body.remote
    const relay = serviceURL(relayUrl, this.development, status)
    if (relay.href !== relayUrl || !relay.pathname.endsWith('/') || typeof issuer !== 'string' || !issuer) {
      throw new ControllerError('invalid-configuration', 'bootstrap', status)
    }
    return { config: { relayUrl, issuer, jwksUrl: serviceURL(jwks, this.development, status).href }, status }
  }

  async ticket(binding, signal) {
    const { body, status } = await this.call('ticket', new URL('relay/tickets', this.bootstrap), {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ role: 'device', ...(binding ? { hostId: binding.hostId, deviceId: binding.deviceId } : {}) }),
    }, true)
    if (typeof body?.ticket !== 'string' || !body.ticket || typeof body.account !== 'string' || !body.account) {
      throw new ControllerError('invalid-response', 'ticket', status)
    }
    return { ticket: body.ticket, account: body.account, status }
  }

  async hosts(config, signal, report = () => {}) {
    const { ticket, account, status: ticketStatus } = await this.ticket(undefined, signal)
    report({ stage: 'ticket', status: ticketStatus })
    const { body, status } = await this.call('hosts', new URL('v1/hosts', config.relayUrl), {
      headers: { authorization: `Bearer ${ticket}` }, signal,
    }, false)
    if (!Array.isArray(body?.hosts)) throw new ControllerError('invalid-response', 'hosts', status)
    report({ stage: 'hosts', status })
    return { hosts: body.hosts, account }
  }
}

// Headless entry point: optionally verify credentials and return a count, never names or credentials.
export async function probeDeviceAccess(client, { verifyHosts, signal } = {}) {
  const steps = []
  try {
    const { config, status } = await client.remote(signal)
    steps.push({ stage: 'bootstrap', status })
    const { account, hosts } = await client.hosts(config, signal, step => steps.push(step))
    const verified = verifyHosts ? (await verifyHosts(config, account, hosts, signal)).length : undefined
    return { ok: true, steps, discovered: hosts.length, ...(verified === undefined ? {} : { verified }) }
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    const { code, stage, status } = error instanceof ControllerError ? error : { code: 'internal', stage: 'probe' }
    steps.push({ stage, ...(status === undefined ? {} : { status }), code,
      ...(error?.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }) })
    return { ok: false, steps }
  }
}
