import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { parseConfig } from './config.js'
import { waitFor } from './login/http.js'
import { verifiedHosts } from './discovery.js'
import { ControllerError, IssuerClient, probeDeviceAccess } from './issuer.js'
import { SchoolSession } from './login/session.js'

// 与现有被控插件相同的学校配置下发地址；部署可用 config.bootstrapUrl 覆盖，插件不保存任何客户端密钥。
export const DEFAULT_BOOTSTRAP_URL = 'https://id.ustc.edu.cn/ai/api/v1/bootstrap'
const DEFAULT_PROFILE_ID = 'ustc'
const DEFAULT_SCOPES = ['openid', 'profile', 'email', 'offline_access']

/**
 * 手机客户端的登记信息（tokenworks-mobile 的 OidcConfig，auth.md §2、§4）。
 * 设备角色按设计只发给手机客户端（remote-trust.md §3.3），所以主控默认用这份登记登录；
 * 桌面收不到它的 App Link 回调，改为由用户把浏览器地址栏的回调链接交回面板。
 */
export const MOBILE_REGISTRATION = Object.freeze({
  issuer: 'https://id.ustc.edu.cn/oidc',
  clientId: 'tokenworks-mobile',
  scopes: Object.freeze([...DEFAULT_SCOPES]),
  resource: 'claude-bootstrap-resource',
  redirectUri: 'https://tokenworks.ustc.edu.cn/tokenworks/app/oauth/callback',
})

const text = value => (typeof value === 'string' && value ? value : undefined)

function registrationOverrides(config, registration) {
  const resource = text(config.resource)
  if (resource) registration.resource = resource
  if (config.redirectUri === 'loopback') delete registration.redirectUri
  else if (text(config.redirectUri)) registration.redirectUri = config.redirectUri
  return registration
}

/**
 * 取当前主控端可用的学校接入参数和登录登记。
 *
 * 默认（`loginClient` 省略或 `mobile`）用手机客户端的登记：设备角色按客户端 id 开通，
 * 而按设计只有手机客户端能请求 `device` 票据；学校侧不需要为主控再登记任何客户端。
 * `loginClient: "host"` 改用本机学校登录条目的登记（签发方地址需要和配置下发地址配对），
 * 显式的 `issuer`、`clientId`、`scopes` 优先于条目。
 */
export async function resolveSchool(ctx, config = {}) {
  const explicitUrl = text(config.bootstrapUrl)
  const explicitProfile = text(config.profileId)
  if (config.loginClient !== 'host') {
    const registration = registrationOverrides(config, {
      issuer: text(config.issuer) ?? MOBILE_REGISTRATION.issuer,
      clientId: text(config.clientId) ?? MOBILE_REGISTRATION.clientId,
      scopes: Array.isArray(config.scopes) && config.scopes.length ? [...config.scopes] : [...MOBILE_REGISTRATION.scopes],
      resource: MOBILE_REGISTRATION.resource,
      redirectUri: MOBILE_REGISTRATION.redirectUri,
    })
    return { bootstrapUrl: explicitUrl ?? DEFAULT_BOOTSTRAP_URL, profileId: explicitProfile ?? DEFAULT_PROFILE_ID, registration }
  }
  const oidc = ctx.get('oidcAccounts')
  let ids
  if (typeof oidc?.configuration === 'function') {
    try { ids = (await oidc.configuration())?.profiles?.map(profile => profile?.id).filter(id => typeof id === 'string' && id) }
    catch { ids = undefined }
  }
  if (explicitProfile && ids !== undefined && !ids.includes(explicitProfile)) throw new ControllerError('school-profile-missing', 'bootstrap')
  const profileId = explicitProfile
    ?? (ids === undefined || ids.includes(DEFAULT_PROFILE_ID) ? DEFAULT_PROFILE_ID : ids.length === 1 ? ids[0] : undefined)
  if (!profileId || (!explicitUrl && profileId !== DEFAULT_PROFILE_ID)) throw new ControllerError('school-config-required', 'bootstrap')
  const configured = config.issuer !== undefined || config.clientId !== undefined
  if (configured && (!text(config.issuer) || !text(config.clientId))) throw new ControllerError('invalid-configuration', 'bootstrap')
  const entry = oidc?.profiles instanceof Map ? oidc.profiles.get(profileId)?.oidc : undefined
  const source = configured ? config : entry
  if (!text(source?.issuer) || !text(source?.clientId)) throw new ControllerError('school-signin-unavailable', 'bootstrap')
  const scopes = config.scopes ?? (entry?.scopes?.length && !configured ? entry.scopes : DEFAULT_SCOPES)
  if (!Array.isArray(scopes) || !scopes.length || scopes.some(scope => !text(scope) || /\s/.test(scope))) throw new ControllerError('invalid-configuration', 'bootstrap')
  const registration = { issuer: source.issuer, clientId: source.clientId, scopes: [...scopes] }
  return { bootstrapUrl: explicitUrl ?? DEFAULT_BOOTSTRAP_URL, profileId, registration: registrationOverrides(config, registration) }
}

// 每个数据目录只有一个令牌轮换、落盘和登录尝试的所有者。最后一个持有者退出时释放，不退出学校账号。
const sessions = new Map()

// 首次登录时目录可能尚未创建；通过已存在的上级目录统一符号链接和真实路径。
async function sessionPath(path) {
  try { return await realpath(path) } catch (error) {
    if (error?.code !== 'ENOENT' || dirname(path) === path) throw new ControllerError('identity-unavailable', 'identity')
    return join(await sessionPath(dirname(path)), basename(path))
  }
}

export function schoolSession(ctx, config = {}, { directory, onChange, onAttempt } = {}) {
  const location = resolve(directory ?? config.dataDirectory ?? parseConfig({}).config.dataDirectory)
  const listener = { ctx, onChange, onAttempt }
  let path, entry, pending, resolving, disposed = false
  const active = () => { if (disposed) throw new ControllerError('login-required', 'bootstrap') }
  const school = () => resolving ??= resolveSchool(ctx, config).catch(error => { resolving = undefined; throw error })

  async function acquire() {
    const { registration, bootstrapUrl } = await school()
    path ??= await sessionPath(location)
    const key = JSON.stringify([registration, bootstrapUrl, config.callbackPort ?? 0, config.development === true])
    while (sessions.get(path)?.closing) await sessions.get(path).closing
    active()
    let shared = sessions.get(path)
    if (shared && key !== shared.key) throw new ControllerError('login-record-mismatch', 'bootstrap')
    if (!shared) {
      const listeners = new Set()
      const services = () => listeners.values().next().value?.ctx.get('desktopServices')
      const session = new SchoolSession({
        registration, services, directory: path, callbackPort: config.callbackPort, allowInsecure: config.development === true,
        openExternal: url => services().openExternal(url),
        onChange: snapshot => { for (const current of listeners) current.onChange?.(snapshot) },
        onAttempt: () => { for (const current of listeners) current.onAttempt?.() },
      })
      shared = { session, key, listeners }
      sessions.set(path, shared)
    }
    entry = shared
    shared.listeners.add(listener)
    if (shared.session.snapshot.signedIn) onChange?.(shared.session.snapshot)
    if (shared.session.attempt) onAttempt?.()
    return shared.session
  }

  const ready = async () => {
    active()
    pending ??= (async () => {
      const session = entry?.session ?? await acquire()
      await session.load()
      active()
      return session
    })().catch(error => { pending = undefined; throw error })
    return pending
  }

  return {
    ready, school,
    async reset() {
      active()
      const session = entry?.session ?? await acquire()
      await session.reset()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      if (!entry) return
      entry.listeners.delete(listener)
      if (entry.listeners.size) return
      entry.closing = entry.session.dispose().finally(() => sessions.delete(path))
      await entry.closing
    },
  }
}

export function makeIssuer({ bootstrapUrl, development, userAgent, clientId, authorizedFetch, now }) {
  if (development !== true && typeof authorizedFetch !== 'function') throw new ControllerError('school-signin-unavailable', 'bootstrap')
  return new IssuerClient({ bootstrapUrl, development: development === true, userAgent, clientId, now,
    authorizedFetch: development === true ? (url, request) => {
      request.headers.set('authorization', 'Bearer local-debug-oidc-access')
      return fetch(url, request)
    } : authorizedFetch,
  })
}

/** 只缓存成功解析的客户端。探针与 Host 以同一登记、同一校正时钟访问学校接口。 */
export function schoolIssuer(ctx, config = {}, { userAgent, session } = {}) {
  let client, pending, profileId
  async function initialize() {
    if (config.development === true) return makeIssuer({ bootstrapUrl: config.bootstrapUrl, development: true, userAgent })
    const school = await (session.school?.() ?? resolveSchool(ctx, config))
    const login = await session.ready()
    profileId = school.profileId
    return makeIssuer({ bootstrapUrl: school.bootstrapUrl, userAgent, clientId: school.registration.clientId,
      now: login.now, authorizedFetch: (url, request) => login.authorizedFetch(url, request) })
  }
  const ready = async signal => {
    signal?.throwIfAborted()
    if (client) return client
    pending ??= initialize().then(result => client = result).catch(error => {
      pending = undefined
      if (error instanceof ControllerError) throw error
      throw new ControllerError(error?.code ?? 'internal', 'bootstrap')
    })
    return waitFor(pending, signal)
  }
  return {
    get profileId() { return profileId },
    get now() { return client?.now ?? Date.now },
    async remote(signal) { return (await ready(signal)).remote(signal) },
    async ticket(binding, signal) { return (await ready(signal)).ticket(binding, signal) },
    async hosts(config, signal, report) { return (await ready(signal)).hosts(config, signal, report) },
    async call(stage, url, init, authorized) { return (await ready(init.signal)).call(stage, url, init, authorized) },
  }
}

export async function probe(ctx, input = {}, signal) {
  signal?.throwIfAborted()
  const { config, invalid } = parseConfig(input)
  if (invalid) return { ok: false, steps: [{ stage: 'bootstrap', code: 'invalid-configuration' }] }
  const session = config.development === true ? undefined : schoolSession(ctx, config)
  try {
    const client = schoolIssuer(ctx, config, { session, userAgent: input.userAgent })
    return await probeDeviceAccess(client, { verifyHosts: (...args) => verifiedHosts(client, ...args), signal })
  } finally { await session?.dispose() }
}
