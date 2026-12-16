import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_BOOTSTRAP_URL, MOBILE_REGISTRATION, resolveSchool, schoolIssuer, schoolSession } from '../lib/probe.js'

const other = 'https://school.example/ai/api/v1/bootstrap'
const entry = { oidc: { issuer: 'https://id.example/oidc', clientId: 'desktop-client', scopes: ['openid'] } }
const mobile = { ...MOBILE_REGISTRATION, scopes: [...MOBILE_REGISTRATION.scopes] }

function accounts(ids, { profiles = true, fetches = [] } = {}) {
  const entries = ids ?? ['ustc']
  return { get: name => (name === 'oidcAccounts' ? {
    ...(ids === undefined ? {} : { async configuration() { return { profiles: ids.map(id => ({ id })) } } }),
    ...(profiles ? { profiles: new Map(entries.map(id => [id, entry])) } : {}),
    async authorizedFetch(profile, url) { fetches.push({ profile, url }); return Response.json({}) },
  } : undefined) }
}

test('the default login reuses the mobile client registration and never touches the host sign-in', async () => {
  const fetches = []
  assert.deepEqual(await resolveSchool(accounts(['campus'], { fetches })), { bootstrapUrl: DEFAULT_BOOTSTRAP_URL, profileId: 'ustc', registration: mobile })
  assert.deepEqual(await resolveSchool({ get: () => undefined }), { bootstrapUrl: DEFAULT_BOOTSTRAP_URL, profileId: 'ustc', registration: mobile })
  const overridden = await resolveSchool(accounts(['campus'], { fetches }), {
    bootstrapUrl: other, clientId: 'other-client', scopes: ['openid'], resource: 'other-resource', redirectUri: 'loopback',
  })
  assert.equal(overridden.bootstrapUrl, other)
  assert.equal(overridden.registration.issuer, MOBILE_REGISTRATION.issuer)
  assert.equal(overridden.registration.clientId, 'other-client')
  assert.deepEqual(overridden.registration.scopes, ['openid'])
  assert.equal(overridden.registration.resource, 'other-resource')
  assert.equal(overridden.registration.redirectUri, undefined, 'loopback keeps the local callback server')
  assert.deepEqual(fetches, [], 'no host token is used for school requests')
})

test('the host login mode keeps the pairing rules and never sends a token for an unpaired profile', async () => {
  const fetches = []
  assert.deepEqual(await resolveSchool(accounts(['ustc'], { fetches }), { loginClient: 'host' }), { bootstrapUrl: DEFAULT_BOOTSTRAP_URL, profileId: 'ustc', registration: entry.oidc })
  assert.deepEqual(await resolveSchool(accounts(['campus'], { fetches }), { loginClient: 'host', bootstrapUrl: other }), { bootstrapUrl: other, profileId: 'campus', registration: entry.oidc })
  await assert.rejects(resolveSchool(accounts(['campus'], { fetches }), { loginClient: 'host' }), { code: 'school-config-required' })
  await assert.rejects(resolveSchool(accounts(['campus', 'other'], { fetches }), { loginClient: 'host', bootstrapUrl: other }), { code: 'school-config-required' })
  await assert.rejects(resolveSchool(accounts(['campus'], { fetches }), { loginClient: 'host', profileId: 'missing', bootstrapUrl: other }), { code: 'school-profile-missing' })
  await assert.rejects(resolveSchool(accounts(['campus'], { fetches, profiles: false }), { loginClient: 'host', bootstrapUrl: other }), { code: 'school-signin-unavailable' })
  await assert.rejects(resolveSchool({ get: () => undefined }, { loginClient: 'host' }), { code: 'school-signin-unavailable' })
  assert.deepEqual(fetches, [], 'no token is sent before the pair is known')

  const session = { ready: () => { throw new Error('the login session must not be built for an unpaired profile') } }
  await assert.rejects(schoolIssuer(accounts(['campus'], { fetches }), { loginClient: 'host' }, { session }).remote(), { code: 'school-config-required' })
  assert.deepEqual(fetches, [])
})

test('a late host sign-in service is picked up on the next call instead of being cached as a failure', async () => {
  let ready = false
  const ctx = { get: name => (name === 'oidcAccounts' ? (ready ? accounts(['ustc']).get(name) : undefined) : undefined) }
  const holder = schoolSession(ctx, { loginClient: 'host' }, { directory: '/tmp/unused' })
  await assert.rejects(holder.ready(), { code: 'school-signin-unavailable' })
  ready = true
  const session = await holder.ready()
  assert.equal(session.snapshot.signedIn, false)
  assert.equal((await session.authorizedFetch('https://id.example/ai/api/v1/bootstrap').catch(error => error.code)), 'login-required')
  await holder.dispose()
})

test('host scopes are independently configurable while issuer and client ID must be a pair', async () => {
  const resolve = config => resolveSchool(accounts(['ustc']), { loginClient: 'host', ...config })
  const scopes = ['openid', 'offline_access']
  assert.deepEqual((await resolve({ scopes })).registration, { ...entry.oidc, scopes })
  const custom = { issuer: 'https://another.example', clientId: 'another-client', scopes }
  assert.deepEqual((await resolve(custom)).registration, custom)
  for (const config of [{ issuer: custom.issuer }, { clientId: custom.clientId }, { scopes: [] }, { scopes: ['openid offline_access'] }]) {
    await assert.rejects(resolve(config), { code: 'invalid-configuration' })
  }
})
