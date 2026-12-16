// RFC 9449 DPoP 证明。密钥只在本插件的 Host 进程里使用，经桌面系统凭据存储加密后落盘，
// 和设备身份密钥是两把不同的钥匙（pairing.md §2、auth.md §5.3）。
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { seal, unseal } from './storage.js'

const hash = value => createHash('sha256').update(value).digest('base64url')
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const normalizedMethods = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'])
const storageError = () => Object.assign(new Error('DPoP needs the desktop system credential store'), { code: 'secret-store-unavailable' })

export function validDpopBinding(value) {
  return typeof value?.jkt === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.jkt)
    && typeof value.sealed === 'string' && value.sealed.length <= 4096 && /^[A-Za-z0-9+/]+={0,2}$/.test(value.sealed)
}

/** RFC 9449 nonce = 1*NQCHAR；不接受拼接或超长的头。 */
export function dpopNonce(response) {
  const value = response.headers.get('dpop-nonce')
  return value && value.length <= 4096 && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(value) ? value : undefined
}

/** 资源接口用 401 + `WWW-Authenticate: DPoP … error="use_dpop_nonce"` 要求带随机数。 */
export function resourceNonceChallenge(response) {
  if (response.status !== 401) return false
  const header = response.headers.get('www-authenticate') ?? ''
  let dpop = false
  for (const [part] of header.matchAll(/(?:[^",]|"(?:[^"\\]|\\.)*")+/g)) {
    let field = part.trim()
    if (!/^\S+?\s*=/.test(field)) {
      const scheme = /^(\S+)(?:[\t ]+(.*))?$/.exec(field)
      dpop = scheme?.[1].toLowerCase() === 'dpop'
      field = scheme?.[2] ?? ''
    }
    const error = dpop && /^error\s*=\s*(.*?)$/i.exec(field)
    if (error && (error[1] === '"use_dpop_nonce"' || error[1] === 'use_dpop_nonce')) return true
  }
  return false
}

export class DpopProof {
  #key
  #header
  #nonces = new Map()
  #allowInsecure

  constructor(key, sealed, { allowInsecure = false } = {}) {
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw storageError()
    const { crv, kty, x, y } = createPublicKey(key).export({ format: 'jwk' })
    const jwk = { crv, kty, x, y } // RFC 7638 顺序，不含私钥参数。
    this.binding = { jkt: hash(JSON.stringify(jwk)), sealed }
    this.#key = key
    this.#allowInsecure = allowInsecure
    this.#header = encode({ typ: 'dpop+jwt', alg: 'ES256', jwk })
  }

  static async create(services, options) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const sealed = await seal(services, privateKey.export({ format: 'der', type: 'pkcs8' }))
    const proof = new DpopProof(privateKey, sealed, options)
    if (!validDpopBinding(proof.binding)) throw storageError()
    return proof
  }

  static async restore(binding, services, options) {
    if (!validDpopBinding(binding)) throw Object.assign(new Error('Invalid DPoP key'), { code: 'login-record-invalid' })
    return unseal(services, binding.sealed, der => {
      const proof = new DpopProof(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }), binding.sealed, options)
      if (proof.binding.jkt !== binding.jkt) throw new Error('Mismatched DPoP key')
      return proof
    })
  }

  /** 发一个带证明的请求；`accessToken` 为空表示令牌接口，不带 `ath`。 */
  async request(fetch, now, endpoint, init, accessToken) {
    const url = new URL(endpoint)
    if ((url.protocol !== 'https:' && !(this.#allowInsecure && url.protocol === 'http:')) || url.username || url.password || url.hash) {
      throw Object.assign(new Error('DPoP requires an HTTPS endpoint'), { code: 'invalid-configuration' })
    }
    const nonceScope = `${accessToken === undefined ? 'as' : 'rs'}:${url.origin}`
    url.search = ''
    const method = init.method ?? 'GET'
    const upper = method.toUpperCase()
    const claims = { jti: randomUUID(), htm: normalizedMethods.has(upper) ? upper : method, htu: url.href, iat: Math.floor(now() / 1000) }
    const nonce = this.#nonces.get(nonceScope)
    if (nonce !== undefined) claims.nonce = nonce
    const headers = new Headers(init.headers)
    if (accessToken !== undefined) {
      claims.ath = hash(accessToken)
      headers.set('authorization', `DPoP ${accessToken}`)
    }
    const input = `${this.#header}.${encode(claims)}`
    const signature = sign('sha256', Buffer.from(input), { key: this.#key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    headers.set('dpop', `${input}.${signature}`)
    const response = await fetch(endpoint, { ...init, headers, redirect: 'error' })
    const next = dpopNonce(response)
    if (next !== undefined) {
      this.#nonces.delete(nonceScope)
      this.#nonces.set(nonceScope, next)
      if (this.#nonces.size > 128) this.#nonces.delete(this.#nonces.keys().next().value)
    }
    return response
  }
}
