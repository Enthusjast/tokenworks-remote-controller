import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { seal, unseal, writeSealed } from './login/storage.js'
import { join } from 'node:path'
import { ControllerError } from './issuer.js'

function identity(privateKey) {
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw new Error('Wrong key type')
  const { x, y } = createPublicKey(privateKey).export({ format: 'jwk' })
  const publicRaw = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')])
  return {
    privateKey, publicRaw, key: publicRaw.toString('base64url'), deviceId: createHash('sha256').update(publicRaw).digest('base64url'),
    sign: bytes => sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

export function newIdentity() {
  return identity(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
}

export function identityScope(config, account, hostId) {
  return createHash('sha256').update(JSON.stringify([config.issuer, config.relayUrl, account, hostId])).digest('hex')
}

export class DeviceStore {
  constructor(directory, services) {
    this.directory = directory
    this.services = services
  }

  #file(scope) {
    if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/.test(scope)) throw new ControllerError('identity-unavailable', 'identity')
    return join(this.directory, `${scope}.key`)
  }

  async read(scope, signal) {
    let sealed
    try { sealed = await readFile(this.#file(scope), { signal }) }
    catch (error) {
      signal?.throwIfAborted()
      if (error?.code === 'ENOENT') return undefined
      throw new ControllerError('identity-unavailable', 'identity')
    }
    const result = await unseal(this.services(), sealed.toString('base64'), plain => {
      const { scope: bound, status, key } = JSON.parse(plain.toString('utf8'))
      if (bound !== scope || !['pending', 'trusted', 'revoked'].includes(status)) throw new Error('Wrong identity scope or state')
      if (status === 'revoked') return { status }
      const raw = Buffer.from(key, 'base64')
      try { return { status, identity: identity(createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' })) } }
      finally { raw.fill(0) }
    }, 'identity-unavailable')
    signal?.throwIfAborted()
    return result
  }

  async write(scope, status, device, signal) {
    signal?.throwIfAborted()
    const destination = this.#file(scope)
    const raw = device?.privateKey.export({ format: 'der', type: 'pkcs8' })
    const plain = Buffer.from(JSON.stringify({ scope, status, key: raw?.toString('base64') }))
    raw?.fill(0)
    const sealed = await seal(this.services(), plain)
    signal?.throwIfAborted()
    await writeSealed(destination, Buffer.from(sealed, 'base64'), signal)
  }

  async forget(scope) {
    try { await rm(this.#file(scope), { force: true }) }
    catch { throw new ControllerError('identity-unavailable', 'identity') }
  }
}
