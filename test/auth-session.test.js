import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DeviceStore, identityScope, newIdentity } from '../lib/device-store.js'
import { DpopProof } from '../lib/login/dpop.js'
import { MOBILE_REGISTRATION, probe, schoolSession } from '../lib/probe.js'

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'controller-auth-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const key = randomBytes(32)
  const services = {
    async secureStorageStatus() { return { available: true } },
    async secureStorageEncrypt(value) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([iv, cipher.update(value, 'base64'), cipher.final(), cipher.getAuthTag()]).toString('base64')
    },
    async secureStorageDecrypt(value) {
      const sealed = Buffer.from(value, 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
      decipher.setAuthTag(sealed.subarray(-16))
      return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString('base64')
    },
  }
  const ctx = { get: name => name === 'desktopServices' ? services : undefined }
  const config = { dataDirectory: directory }
  const { issuer, clientId, resource } = MOBILE_REGISTRATION
  const file = join(directory, 'school-session.json')
  const proof = await DpopProof.create(services)
  const record = { account: { sub: 'test-1', name: 'Student' }, refreshToken: 'refresh-0', dpop: proof.binding, registration: { issuer, clientId, resource } }
  await writeFile(file, await services.secureStorageEncrypt(Buffer.from(JSON.stringify(record)).toString('base64')))
  const tokens = []
  const controls = {}
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/openid-configuration')) return Response.json({
      issuer, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, authorization_endpoint: `${issuer}/authorize`,
    })
    if (url.endsWith('/token')) {
      const header = JSON.parse(Buffer.from(init.headers.get('dpop').split('.')[0], 'base64url'))
      const jkt = createHash('sha256').update(JSON.stringify(header.jwk)).digest('base64url')
      assert.equal(jkt, proof.binding.jkt)
      tokens.push(init.body.get('refresh_token'))
      await controls.hold?.(init.signal)
      return Response.json({ access_token: `e30.${encode({ cnf: { jkt } })}.c2ln`, token_type: 'DPoP', refresh_token: `refresh-${tokens.length}` })
    }
    if (url.endsWith('/bootstrap')) return Response.json({ remote: {
      relay_url: 'https://relay.example/', credential_issuer: issuer, credential_jwks_url: `${issuer}/jwks`,
    } })
    if (url.endsWith('/tickets')) return Response.json({ account: 'test-1', ticket: 'single-use' })
    if (url.endsWith('/hosts')) return Response.json({ hosts: [] })
    if (url.endsWith('/resource')) {
      if (controls.rejectOnce) { controls.rejectOnce = false; return Response.json({}, { status: 401 }) }
      return Response.json({ ok: true })
    }
    throw new Error('unexpected network request')
  })
  return { ctx, config, file, controls, services, tokens, directory }
}

test('a probe shares token rotation with live owners, refuses other registrations and releases its lease', async t => {
  const { ctx, config, file, controls, tokens } = await fixture(t)
  const first = schoolSession(ctx, config)
  const login = await first.ready()
  const snapshots = []
  const alias = join(config.dataDirectory, 'alias')
  await symlink(config.dataDirectory, alias, 'junction')
  const second = schoolSession(ctx, config, { directory: alias, onChange: snapshot => snapshots.push(snapshot) })
  const session = await second.ready()
  assert.equal(snapshots[0].signedIn, true, 'late owners see the restored account')
  const sealed = await readFile(file, 'utf8')
  const mismatch = await probe(ctx, { ...config, clientId: 'another-registration' })
  assert.equal(mismatch.steps[0].code, 'login-record-mismatch')
  assert.equal(await readFile(file, 'utf8'), sealed)
  assert.equal((await probe(ctx, config)).ok, true)
  await first.dispose()
  controls.rejectOnce = true
  assert.equal((await session.authorizedFetch('https://school.example/resource')).status, 200)
  assert.deepEqual(tokens, ['refresh-0', 'refresh-1'])
  await second.dispose()
  await assert.rejects(login.begin(), { code: 'login-required' })
  assert.equal((await probe(ctx, config)).ok, true)
  assert.deepEqual(tokens, ['refresh-0', 'refresh-1', 'refresh-2'], 'the last release leaves the persisted account intact')
})

test('signing out while a real probe refreshes aborts the account task and prevents stale persistence', async t => {
  const { ctx, config, controls, directory } = await fixture(t)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const holder = schoolSession(ctx, config)
  const session = await holder.ready()
  controls.hold = signal => { started.resolve(signal); return finish.promise }
  const checking = probe(ctx, config)
  const signal = await started.promise
  await session.signOut()
  assert.equal(signal.aborted, true)
  finish.resolve()
  assert.deepEqual((await checking).steps, [{ stage: 'bootstrap', code: 'login-required' }])
  assert.deepEqual(await readdir(directory), [])
  await holder.dispose()
})

test('a cancelled probe does not interrupt the host refresh even while the proof is being unsealed', async t => {
  const { ctx, config, services, tokens } = await fixture(t)
  const holder = schoolSession(ctx, config)
  const session = await holder.ready()
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const decrypt = services.secureStorageDecrypt
  let restores = 0
  services.secureStorageDecrypt = async sealed => { restores++; started.resolve(); await finish.promise; return decrypt(sealed) }
  const stop = new AbortController()
  const checking = probe(ctx, config, stop.signal)
  await started.promise
  const host = session.authorizedFetch('https://school.example/resource')
  stop.abort()
  await assert.rejects(checking, { name: 'AbortError' })
  finish.resolve()
  assert.equal((await host).status, 200)
  assert.equal(restores, 1)
  assert.deepEqual(tokens, ['refresh-0'])
  await holder.dispose()
})

test('all credential kinds reject basic_text; forgetting one device never removes the school record or another device', async t => {
  const { ctx, config, directory, services, file } = await fixture(t)
  const store = new DeviceStore(directory, () => services)
  const first = identityScope(config, 'account', 'host-a')
  const second = identityScope(config, 'account', 'host-b')
  const device = newIdentity()
  await store.write(first, 'trusted', device)
  await store.write(second, 'trusted', device)
  const status = services.secureStorageStatus
  services.secureStorageStatus = async () => ({ available: true, backend: 'basic_text' })
  const holder = schoolSession(ctx, config)
  for (const operation of [() => holder.ready(), () => DpopProof.create(services), () => store.read(first), () => store.write(first, 'trusted', device)]) {
    await assert.rejects(operation(), { code: 'secret-store-unavailable' })
  }
  services.secureStorageStatus = status
  const original = await readFile(file, 'utf8')
  await store.forget(first)
  assert.equal(await store.read(first), undefined)
  assert.equal((await store.read(second)).identity.deviceId, device.deviceId)
  assert.equal(await readFile(file, 'utf8'), original)
  await holder.reset()
  assert.equal((await store.read(second)).status, 'trusted')
  await holder.dispose()
})
