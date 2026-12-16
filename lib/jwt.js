// ES256 JWT 的验证（pairing.md §8；MOBILE-BRIDGE.md §9.1，负责人 2026-11-27 定）。用 node:crypto，不引入第三方库：
// - 只认 ES256，alg 和 typ 写死，其余一律拒绝（包括 none、HS256）；带 crit 的头部也拒绝。
// - 签名按 ieee-p1363（JOSE 的 r ‖ s）校验，公钥只用签发方 JWKS 里的 P-256 公钥，按 kid 选。
// - 签名验过之后再核对 iss、aud、exp、typ（和 iat 不在未来）。
// 两个签发方（ai-bootstrap、开发签发方）给票据的 typ 是 JWT，给电脑凭据的是 tw-host+jwt。
import { createPublicKey, verify } from 'node:crypto'
import { decodeBase64url } from './util.js'
import { waitFor } from './login/http.js'

const CLOCK_SKEW_SECONDS = 60
export const HOST_CREDENTIAL_TYP = 'tw-host+jwt'

function part(value) {
  const bytes = decodeBase64url(value)
  if (!bytes) throw new Error('malformed JWT segment')
  return JSON.parse(bytes.toString('utf8'))
}

/**
 * 签发方公钥（JWKS）。按 `kid` 选用，带缓存；验证失败时最多重取一次（pairing.md §2.1）。
 * `fetchKeys` 返回 `{keys: [...]}`。
 */
export class Jwks {
  #fetchKeys
  #keys = new Map()
  #fetchedAt = 0
  #inflight

  constructor(fetchKeys, { maxAgeMs = 10 * 60_000 } = {}) {
    this.#fetchKeys = fetchKeys
    this.maxAgeMs = maxAgeMs
  }

  async #fetch(signal) {
    const document = await this.#fetchKeys(signal)
    signal.throwIfAborted()
    const keys = new Map()
    for (const jwk of document.keys) {
      if (jwk?.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.kid !== 'string') continue
      if ((jwk.use !== undefined && jwk.use !== 'sig') || (jwk.alg !== undefined && jwk.alg !== 'ES256')) continue
      try { keys.set(jwk.kid, createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' })) } catch { /* 坏的公钥跳过 */ }
    }
    this.#keys = keys
    this.#fetchedAt = Date.now()
  }

  async #refresh(signal) {
    signal?.throwIfAborted()
    if (!this.#inflight) {
      const controller = new AbortController()
      const task = { controller, waiters: 0, promise: this.#fetch(controller.signal).finally(() => {
        if (this.#inflight === task) this.#inflight = undefined
      }) }
      this.#inflight = task
    }
    const task = this.#inflight
    task.waiters++
    try { await waitFor(task.promise, signal) }
    finally {
      if (--task.waiters === 0 && this.#inflight === task) {
        this.#inflight = undefined
        task.controller.abort()
      }
    }
  }

  async key(kid, { force = false, signal } = {}) {
    if (force || !this.#fetchedAt || Date.now() - this.#fetchedAt > this.maxAgeMs) await this.#refresh(signal)
    return this.#keys.get(kid)
  }

  // 同一轮发现只有一次主动刷新机会。轮换查询失败不影响已缓存且仍在有效期内的公钥。
  batch(signal) {
    let refreshed = false
    let snapshot
    let failure
    return {
      get failure() { return failure },
      key: async (kid, { force = false } = {}) => {
        if (!snapshot) {
          await this.key(kid, { signal })
          snapshot = this.#keys
        }
        if (force) {
          if (refreshed) return undefined
          refreshed = true
          if (snapshot === this.#keys) {
            try { await this.#refresh(signal) }
            catch (error) { signal?.throwIfAborted(); failure = error; return undefined }
          }
          snapshot = this.#keys
        }
        return snapshot.get(kid)
      },
    }
  }
}

/**
 * 验证一个 ES256 JWT，返回载荷；任何一项不过就抛错。
 * @param {string} token
 * @param {{jwks: Pick<Jwks, 'key'>, issuer: string, audience: string, typ?: string, now?: () => number}} options
 */
export async function verifyJwt(token, { jwks, issuer, audience, typ, now = Date.now }) {
  if (typeof token !== 'string' || token.length > 8192) throw new Error('bad token')
  const segments = token.split('.')
  if (segments.length !== 3) throw new Error('bad token')
  const header = part(segments[0])
  const payload = part(segments[1])
  const signature = decodeBase64url(segments[2], 64)
  if (typeof typ !== 'string') throw new Error('expected token type is required')
  if (header?.alg !== 'ES256' || typeof header.kid !== 'string' || header.crit !== undefined || header.jwk !== undefined || header.jku !== undefined || header.x5u !== undefined) throw new Error('bad token header')
  if (header.typ !== typ) throw new Error('bad token type')
  if (!signature) throw new Error('bad token signature')
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error('bad token payload')
  const input = Buffer.from(`${segments[0]}.${segments[1]}`, 'ascii')
  const check = key => key !== undefined && verify('sha256', input, { key, dsaEncoding: 'ieee-p1363' }, signature)
  if (!check(await jwks.key(header.kid)) && !check(await jwks.key(header.kid, { force: true }))) throw new Error('bad token signature')
  // 签名验过之后再看声明，所有时间声明使用同一读数。
  const seconds = Math.floor(now() / 1000)
  if (payload.nbf !== undefined && (!Number.isSafeInteger(payload.nbf) || payload.nbf > seconds)) throw new Error('token not yet valid')
  if (payload.iss !== issuer) throw new Error('bad token issuer')
  if (payload.aud !== audience) throw new Error('bad token audience')
  if (!Number.isSafeInteger(payload.exp) || payload.exp <= seconds) throw new Error('token expired')
  if (Number.isSafeInteger(payload.iat) && payload.iat > seconds + CLOCK_SKEW_SECONDS) throw new Error('token from the future')
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('bad token subject')
  return payload
}
