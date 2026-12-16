import { createHash } from 'node:crypto'
import { ControllerError } from './issuer.js'

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_PROMPT_CHARS = 100_000
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const fail = code => new ControllerError(code, 'request')

// companion-v1 counts Unicode code points, not UTF-16 units or encoded bytes.
export function checkPromptLength(parts, limit = MAX_PROMPT_CHARS) {
  let remaining = Math.min(limit, MAX_PROMPT_CHARS)
  let units = 0
  for (const part of parts) if (part.type === 'text') units += part.text.length
  if (units <= remaining) return
  for (const part of parts) {
    if (part.type !== 'text') continue
    for (const _ of part.text) if (--remaining < 0) throw fail('too-large')
  }
}

function imageLimit(hello) {
  if (!hello?.capabilities?.includes('attachments.image') || !Number.isSafeInteger(hello.maxAttachmentBytes)
    || hello.maxAttachmentBytes <= 0) throw fail('not-supported')
  return Math.min(MAX_ATTACHMENT_BYTES, hello.maxAttachmentBytes)
}

function checkMetadata({ mediaType, width, height, size }, limit, thumb = false) {
  if (!TYPES.has(mediaType)) throw fail('not-supported')
  if (!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(width) || width < 1
    || !Number.isSafeInteger(height) || height < 1) throw fail('bad-request')
  if (size > limit || Math.max(width, height) > (thumb ? 512 : 65_535) || width * height > 64_000_000) throw fail('too-large')
}

// The preview is untrusted. Check the encoded raster's own dimensions, not
// just the JSON supplied by the peer. Never pass through URLs, SVG or animation.
function matchesPng(data, width, height) {
  if (data.length < 45 || data.readUInt32BE() !== 0x89504e47 || data.readUInt32BE(4) !== 0x0d0a1a0a
    || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR'
    || data.readUInt32BE(16) !== width || data.readUInt32BE(20) !== height) return false
  let pixels = false
  for (let offset = 33; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset)
    const type = data.toString('latin1', offset + 4, offset + 8)
    offset += 12 + size
    if (type === 'IHDR' || type === 'acTL') return false
    if (type === 'IDAT' && size) pixels = true
    if (type === 'IEND') return pixels && !size && offset === data.length
  }
  return false
}

function matchesJpeg(data, width, height) {
  if (data.length < 12 || data.readUInt16BE() !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false
  let found = false
  for (let offset = 2; offset + 4 <= data.length;) {
    if (data[offset++] !== 0xff) return false
    while (data[offset] === 0xff) offset++
    if (offset + 3 > data.length) return false
    const marker = data[offset++]
    const size = data.readUInt16BE(offset)
    if (size < 2 || offset + size > data.length - 2) return false
    if (marker === 0xda) return found && offset + size < data.length - 2 // start of scan
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (found || size < 8 || data.readUInt16BE(offset + 3) !== height || data.readUInt16BE(offset + 5) !== width) return false
      found = true
    }
    offset += size
  }
  return false
}

function matchesWebp(data, width, height) {
  if (data.length < 26 || data.toString('latin1', 0, 4) !== 'RIFF' || data.readUInt32LE(4) !== data.length - 8
    || data.toString('latin1', 8, 12) !== 'WEBP') return false
  let found = false
  let offset = 12
  while (offset + 8 <= data.length) {
    const type = data.toString('latin1', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    offset += 8
    if (offset + size > data.length || type === 'ANIM' || type === 'ANMF') return false
    if (type === 'VP8X') {
      if (offset !== 20 || size !== 10 || data[offset] & 2 || data.readUIntLE(offset + 4, 3) + 1 !== width
        || data.readUIntLE(offset + 7, 3) + 1 !== height) return false
    } else if (type === 'VP8L') {
      if (found || size < 5 || data[offset] !== 0x2f) return false
      const bits = data.readUInt32LE(offset + 1)
      if ((bits & 0x3fff) + 1 !== width || ((bits >>> 14) & 0x3fff) + 1 !== height) return false
      found = true
    } else if (type === 'VP8 ') {
      if (found || size < 10 || data.readUIntBE(offset + 3, 3) !== 0x9d012a
        || (data.readUInt16LE(offset + 6) & 0x3fff) !== width || (data.readUInt16LE(offset + 8) & 0x3fff) !== height) return false
      found = true
    }
    offset += size + (size & 1)
  }
  return found && offset === data.length
}

function imageBytes({ size, mediaType, width, height }, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) throw fail('bad-request')
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const matches = mediaType === 'image/png' ? matchesPng : mediaType === 'image/jpeg' ? matchesJpeg : matchesWebp
  if (!matches(data, width, height)) throw fail('bad-request')
  return data
}

function uploadId(requestId, index) {
  // Stable across retries, including consecutive occurrences of the same image.
  const hash = createHash('sha256').update(`attachments.put\0${requestId}\0${index}`).digest()
  hash[6] = (hash[6] & 15) | 0x80
  hash[8] = (hash[8] & 63) | 0x80
  const hex = hash.toString('hex', 0, 16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function imageName(ref) {
  const leaf = typeof ref.name === 'string' ? ref.name.split(/[\\/]/).pop().replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : ''
  return leaf && leaf !== '.' && leaf !== '..' && leaf.length <= 255 ? leaf : `image.${ref.mediaType.slice(6)}`
}

/** Only the local DSH attachment service resolves a durable, admitted ImageBlock. */
export async function promptParts(ctx, channel, hello, message, requestId, onProgress) {
  if (!Array.isArray(message?.content)) throw fail('bad-request')
  const parts = []
  const images = []
  for (const part of message.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (part.text) parts.push({ type: 'text', text: part.text })
      continue
    }
    if (part?.type !== 'image' || part.offloaded) throw fail('not-supported')
    const limit = imageLimit(hello)
    const ref = part.attachment
    if (typeof ref?.attachmentId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId)) throw fail('bad-request')
    const meta = { mediaType: ref.mediaType, size: ref.bytes, width: ref.width, height: ref.height }
    checkMetadata(meta, limit)
    meta.name = imageName(ref)
    if (images.length >= 20) throw fail('too-large')
    images.push({ index: parts.length, ref, meta })
    parts.push({ type: 'image', ...meta })
  }
  if (!parts.length) throw fail('bad-request')
  checkPromptLength(parts, hello?.maxPromptChars)
  if (!images.length) return parts
  if (typeof ctx?.attachments?.readImage !== 'function') throw fail('attachment-unavailable')
  const total = images.length
  let completed = 0
  onProgress?.({ completed, total })
  // Validate the entire descriptor list before starting I/O. Resolve and upload
  // one at a time so the caller never buffers a whole message's worth of bytes.
  for (const { index, ref, meta } of images) {
    let stored
    try { stored = await ctx.attachments.readImage(ref) }
    catch { throw fail('attachment-unavailable') }
    if (stored?.ref?.attachmentId !== ref.attachmentId) throw fail('attachment-unavailable')
    const bytes = imageBytes(meta, stored.data)
    try {
      const { attachmentId } = await channel.upload({ requestId: uploadId(requestId, index), ...meta }, bytes)
      parts[index].attachmentId = attachmentId
    } catch (error) {
      if (['too-large', 'bad-request', 'not-supported'].includes(error?.code)) throw error
      throw fail('attachment-upload-failed')
    }
    completed++
    onProgress?.({ completed, total })
  }
  return parts
}

/** Called only for an explicit user preview. Remote ids never enter local storage. */
export async function imagePreview(channel, hello, attachmentId, variant = 'thumb') {
  const limit = imageLimit(hello)
  if (typeof attachmentId !== 'string' || !attachmentId || (variant !== 'thumb' && variant !== 'full')) throw fail('bad-request')
  const result = await channel.download(attachmentId, variant)
  checkMetadata(result, limit, variant === 'thumb')
  return { mediaType: result.mediaType, data: imageBytes(result, result.body).toString('base64') }
}
