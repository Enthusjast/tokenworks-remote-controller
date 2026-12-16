import { ControllerError } from './issuer.js'
import { HOST_CREDENTIAL_TYP, Jwks, verifyJwt } from './jwt.js'
import { decodeBase64url } from './util.js'

// 缓存随签发方客户端释放，不跨开发/生产环境或不同信任来源共享。
const caches = new WeakMap()
function keysFor(client, { issuer, jwksUrl }) {
  let cache = caches.get(client)
  if (!cache) caches.set(client, cache = new Map())
  const key = JSON.stringify([issuer, jwksUrl])
  let jwks = cache.get(key)
  if (!jwks) {
    jwks = new Jwks(async signal => {
      const { body } = await client.call('jwks', jwksUrl, { signal }, false)
      if (!Array.isArray(body?.keys)) throw new ControllerError('invalid-response', 'jwks')
      return body
    })
    if (cache.size >= 16) cache.delete(cache.keys().next().value)
    cache.set(key, jwks)
  }
  return jwks
}

export async function verifiedHosts(client, config, account, entries, signal) {
  signal?.throwIfAborted()
  if (!entries.length) return []
  const jwks = keysFor(client, config).batch(signal)
  const result = new Map()
  for (const entry of entries) {
    signal?.throwIfAborted()
    if (!decodeBase64url(entry?.hostId, 32) || typeof entry.online !== 'boolean') continue
    let claims
    try {
      claims = await verifyJwt(entry.credential, { jwks, issuer: config.issuer, audience: config.relayUrl, typ: HOST_CREDENTIAL_TYP, now: client.now })
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof ControllerError) throw error
      continue
    }
    const channelKey = decodeBase64url(claims.channelKey, 32)
    if (claims.hostId !== entry.hostId || claims.sub !== account || !channelKey || !Number.isSafeInteger(claims.iat)
      || claims.exp <= claims.iat || claims.exp - claims.iat > 7 * 86400
      || typeof claims.name !== 'string' || !claims.name.trim() || [...claims.name].length > 64) continue
    result.set(entry.hostId, {
      id: entry.hostId, name: claims.name, channelKey, online: entry.online,
      lastSeenAt: Number.isSafeInteger(entry.lastSeenAt) ? entry.lastSeenAt : null,
      registered: new Set(Array.isArray(entry.devices) ? entry.devices.map(device => device?.deviceId) : []),
    })
  }
  if (!result.size && jwks.failure) throw jwks.failure
  return [...result.values()]
}

export async function discover(client, signal) {
  const { config } = await client.remote(signal)
  const { account, hosts } = await client.hosts(config, signal)
  const verified = await verifiedHosts(client, config, account, hosts, signal)
  signal?.throwIfAborted()
  return { account, config, hosts: verified }
}
