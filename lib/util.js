export function decodeBase64url(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  const decoded = Buffer.from(value, 'base64url')
  if (length !== undefined && decoded.length !== length) return undefined
  return decoded.toString('base64url') === value ? decoded : undefined
}

export function websocketUrl(base, suffix) {
  const url = new URL(base)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname}${suffix}`
  return url.toString()
}

/** 重连退避：从 1 秒起每次翻倍，最长 60 秒，带随机抖动（relay.md §10）。 */
export function backoff(attempt) {
  const base = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6))
  return Math.round(base / 2 + Math.random() * base / 2)
}
