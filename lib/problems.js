// @ts-check
const temporary = new Set(['network', 'disconnected', 'connection-timeout', 'request-timeout', 'rate-limited', 'remote-unavailable', 'unavailable', 'host-offline'])
const expired = new Set(['login-required', 'login-expired', 'dpop-required', 'login-record-invalid', 'login-record-mismatch'])

/** Keep server messages, paths, tokens and opaque transport exceptions off the wire.
 * @param {unknown} failure @param {string} [fallback] */
export function codeOf(failure, fallback = 'internal') {
  const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : undefined
  return typeof code === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(code) ? code : fallback
}
/** @param {unknown} failure */
export function loginRequired(failure) { return expired.has(codeOf(failure)) }
/** @param {{code:string,status?:number}} failure */
export function retryable(failure) {
  return temporary.has(failure.code) || (failure.status !== undefined && failure.status >= 500 && failure.status < 600)
}
/** @param {import('./runtime.js').Problem} failure */
export function publicProblem(failure) {
  const { stage, status, retryAfterMs } = failure
  return {
    code: codeOf(failure), stage, retryable: retryable(failure),
    ...(status === undefined ? {} : { status }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(stage === 'ticket' && typeof failure.detail === 'string' ? { detail: failure.detail.slice(0, 300) } : {}),
  }
}
