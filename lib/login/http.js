const MAX_JSON = 1024 * 1024

// 所有外部 JSON 共用上限；流中断保留为网络错误，格式不符或超限则返回 undefined。
export async function readJSON(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > MAX_JSON) return undefined
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) } catch { return undefined }
}

export function retryAfter(response, now = Date.now) {
  const value = response.headers.get('retry-after')?.trim()
  if (!value) return undefined
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now()
  return Number.isSafeInteger(ms) ? Math.max(0, ms) : undefined
}

// 只取消本调用方的等待；共享任务的生命周期由会话或密钥缓存管理。
export function waitFor(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
