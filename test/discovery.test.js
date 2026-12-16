import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import test from 'node:test'
import { verifiedHosts } from '../lib/discovery.js'
import { ControllerError } from '../lib/issuer.js'

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const account = 'ustc:test-account'
const config = { jwksUrl: 'https://issuer.example/jwks', issuer: 'https://issuer.example', relayUrl: 'https://relay.example/' }
const hostId = randomBytes(32).toString('base64url')
const channelKey = randomBytes(32).toString('base64url')
const now = Math.floor(Date.now() / 1000)
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const hostCredential = (claims, key = privateKey) => {
  const input = `${encode({ alg: 'ES256', typ: 'tw-host+jwt', kid: 'key' })}.${encode({ iss: config.issuer, aud: config.relayUrl,
    sub: account, iat: now, exp: now + 3600, hostId, channelKey, name: 'Signed name', ...claims,
  })}`
  return `${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}
const client = { async call(stage, url) {
  assert.equal(stage, 'jwks')
  assert.equal(url, config.jwksUrl)
  return { body: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key' }] } }
} }
const host = (claims, key) => ({ hostId, online: true, name: 'Untrusted relay name', credential: hostCredential(claims, key) })

test('discovery uses only verified host identity, name and channel key', async () => {
  const [computer] = await verifiedHosts(client, config, account, [host()])
  assert.equal(computer.name, 'Signed name')
  assert.equal(computer.id, hostId)
  assert.equal(computer.channelKey.toString('base64url'), channelKey)
  for (const value of [host({ sub: 'ustc:other' }), host({ hostId: randomBytes(32).toString('base64url') }),
    host({ iss: 'https://other.example' }), host({ aud: 'https://other.example/' }), host({ exp: now - 1 }),
    host({ nbf: now + 3600 }), host({ channelKey: 'short' }), host({}, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)]) {
    assert.deepEqual(await verifiedHosts(client, config, account, [value]), [])
  }
})

const document = key => ({ body: { keys: [{ ...key.export({ format: 'jwk' }), kid: 'key' }] } })

test('host discovery reuses issuer keys, limits rotation to one refresh per batch and retains verified hosts on refresh failure', async () => {
  const rotated = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  let downloads = 0
  let current = publicKey
  const issuer = { async call() {
    downloads++
    if (!current) throw new ControllerError('network', 'jwks')
    return document(current)
  } }
  const discover = (...hosts) => verifiedHosts(issuer, config, account, hosts)
  const other = host({ name: 'new' }, rotated.privateKey)
  assert.equal((await discover(other, other, host(), other))[0].name, 'Signed name')
  assert.equal(downloads, 2)
  assert.equal((await discover(host()))[0].id, hostId)
  assert.equal(downloads, 2)
  current = undefined
  assert.equal((await discover(other, host(), other))[0].id, hostId)
  assert.equal(downloads, 3)
  current = rotated.publicKey
  assert.equal((await discover(other))[0].name, 'new')
  assert.equal(downloads, 4)
  await verifiedHosts(issuer, { ...config, jwksUrl: config.jwksUrl + '/v2' }, account, [other])
  assert.equal(downloads, 5)
})

test('overlapping discovery calls share key downloads but abort independently and never reuse a cancelled signal', async () => {
  const gate = Promise.withResolvers()
  const signals = []
  const issuer = { async call(_stage, _url, { signal }) {
    signals.push(signal)
    await gate.promise
    return document(publicKey)
  } }
  const stop = new AbortController()
  const first = verifiedHosts(issuer, config, account, [host()], stop.signal)
  const second = verifiedHosts(issuer, config, account, [host()])
  stop.abort()
  await assert.rejects(first, { name: 'AbortError' })
  gate.resolve()
  assert.equal((await second)[0].id, hostId)
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  await verifiedHosts(issuer, config, account, [host({}, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)])
  assert.notEqual(signals[0], signals[1])
  assert.equal(signals[1].aborted, false)
})

test('the corrected issuer clock is used for iat, nbf and expiration', async () => {
  const corrected = { ...client, now: () => (now + 600) * 1000 }
  assert.equal((await verifiedHosts(corrected, config, account, [host({ iat: now + 599, nbf: now + 600 })]))[0].id, hostId)
  assert.deepEqual(await verifiedHosts(corrected, config, account, [host({ exp: now + 500 })]), [])
})
