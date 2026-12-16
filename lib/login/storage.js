import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ControllerError } from '../issuer.js'

const failure = code => new ControllerError(code, 'identity')

export async function secureStorage(services) {
  if (typeof services?.secureStorageStatus !== 'function') throw failure('desktop-services-missing')
  let status
  try { status = await services.secureStorageStatus() } catch { throw failure('secret-store-unavailable') }
  if (status?.available !== true || status.backend === 'basic_text') throw failure('secret-store-unavailable')
  return services
}

/** 加密和解密均接管明文 Buffer；不得把它传出解码回调。 */
export async function seal(services, plain) {
  try {
    const store = await secureStorage(services)
    if (typeof store.secureStorageEncrypt !== 'function') throw failure('desktop-services-missing')
    let sealed
    try { sealed = await store.secureStorageEncrypt(plain.toString('base64')) } catch { throw failure('secret-store-unavailable') }
    if (typeof sealed !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(sealed)) throw failure('secret-store-unavailable')
    return sealed
  } finally { plain.fill(0) }
}

export async function unseal(services, sealed, decode, invalid = 'login-record-invalid') {
  const store = await secureStorage(services)
  if (typeof store.secureStorageDecrypt !== 'function') throw failure('desktop-services-missing')
  let plain
  try {
    try { plain = Buffer.from(await store.secureStorageDecrypt(sealed), 'base64') }
    catch {
      // 解密期间钥匙串可能被锁定，不能把这种情况归类为记录损坏。
      await secureStorage(store)
      throw failure(invalid)
    }
    try { return decode(plain) } catch { throw failure(invalid) }
  } finally { plain?.fill(0) }
}

export async function writeSealed(destination, bytes, signal) {
  const temporary = `${destination}.${randomUUID()}.tmp`
  try {
    signal?.throwIfAborted()
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    await writeFile(temporary, bytes, { mode: 0o600, signal, flag: 'wx', flush: true })
    signal?.throwIfAborted()
    await rename(temporary, destination)
  } catch {
    await rm(temporary, { force: true }).catch(() => {})
    signal?.throwIfAborted()
    throw failure('identity-unavailable')
  }
}
