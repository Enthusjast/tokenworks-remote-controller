import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { imagePreview, promptParts } from '../lib/attachments.js'
import { encodePlaintextFrame } from '../vendor/companion-protocol/index.js'

// Two by one pixels, encoded as three different raster formats.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNwmDnTYeZMAAlzAuU6eTJzAAAAAElFTkSuQmCC', 'base64')
const jpeg = Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAL/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCACKMf/9k=', 'base64')
const webp = Buffer.from('UklGRjQAAABXRUJQVlA4ICgAAACwAQCdASoCAAEAAUAmJaACdLoABKoAAP4THIyG3Rz/5sD+zf3o6ZgA', 'base64')
const hello = { capabilities: ['sessions.prompt', 'attachments.image'], maxAttachmentBytes: 1024, maxPromptChars: 2 }
const text = text => ({ type: 'text', text })
const meta = { width: 2, height: 1, mediaType: 'image/png' }
const ref = { ...meta, bytes: png.length, attachmentId: `sha256:${createHash('sha256').update(png).digest('hex')}`, name: 'C:\\private\\photo.png' }
const image = { type: 'image', attachment: ref }
const local = { attachments: { readImage: async ref => ({ ref, data: png }) } }

test('ordered DSH references upload with per-occurrence ids stable across retries; only remote ids reach the prompt', async () => {
  const requestId = randomUUID()
  const message = { content: [text('甲'), image, text('𠮷'), image] }
  const uploads = []
  const progress = []
  const channel = {
    async upload(params, bytes) {
      uploads.push({ params, bytes })
      return { attachmentId: `remote:${params.requestId}` }
    },
  }
  const parts = await promptParts(local, channel, hello, message, requestId, value => progress.push(value))
  const remote = id => ({ ...meta, type: 'image', name: 'photo.png', size: png.length, attachmentId: `remote:${id}` })
  for (const { params, bytes } of uploads) {
    assert.deepEqual(bytes, png)
    assert.equal(params.name, 'photo.png')
    assert.equal(JSON.stringify(params).includes(ref.attachmentId), false)
    encodePlaintextFrame({ t: 'req', id: 1, method: 'attachments.put', params }, bytes, { direction: 'c2h', maxAttachmentBytes: 1024 })
  }
  assert.deepEqual(parts, [text('甲'), remote(uploads[0].params.requestId), text('𠮷'), remote(uploads[1].params.requestId)])
  assert.deepEqual(progress, [{ completed: 0, total: 2 }, { completed: 1, total: 2 }, { completed: 2, total: 2 }])
  assert.notEqual(uploads[0].params.requestId, uploads[1].params.requestId)
  assert.deepEqual(await promptParts(local, channel, hello, message, requestId), parts)
  await promptParts(local, channel, hello, message, randomUUID())
  assert.notEqual(uploads[0].params.requestId, uploads[4].params.requestId)
})

test('invalid prompt parts and unnegotiated limits fail before reading or sending any attachment', async () => {
  let reads = 0
  const ctx = { attachments: { readImage() { reads++ } } }
  const convert = (content, options = {}) => promptParts(ctx, null, { ...hello, ...options }, { content }, randomUUID())
  await assert.rejects(convert([image, text('𠮷呀'), text('a')]), { code: 'too-large' })
  await assert.rejects(convert([image], { maxAttachmentBytes: png.length - 1 }), { code: 'too-large' })
  await assert.rejects(convert([image], { capabilities: [] }), { code: 'not-supported' })
  await assert.rejects(convert([image, { type: 'file', path: '/tmp/secret' }]), { code: 'not-supported' })
  await assert.rejects(convert([{ ...image, offloaded: true }]), { code: 'not-supported' })
  await assert.rejects(convert([{ type: 'image', url: 'file:///tmp/secret' }]), { code: 'bad-request' })
  for (const changes of [{ attachmentId: '../secret' }, { attachmentId: 'https://host/image' }, { bytes: 0 }, { width: 0 }, { height: 1.5 }]) {
    await assert.rejects(convert([image, { type: 'image', attachment: { ...ref, ...changes } }]), { code: 'bad-request' })
  }
  await assert.rejects(convert([{ type: 'image', attachment: { ...ref, mediaType: 'image/svg+xml' } }]), { code: 'not-supported' })
  await assert.rejects(convert([]), { code: 'bad-request' })
  assert.equal(reads, 0)
})

test('missing or inconsistent stored bytes never upload, and retryable upload errors do not expose local paths', async () => {
  let uploads = 0
  const channel = { async upload() { uploads++; throw new Error('/private/secret') } }
  const convert = ctx => promptParts(ctx, channel, hello, { content: [image] }, randomUUID())
  await assert.rejects(convert({}), { code: 'attachment-unavailable' })
  await assert.rejects(convert({ attachments: { readImage() { throw new Error('/private/secret') } } }), { message: 'attachment-unavailable' })
  for (const data of [png.subarray(1), Buffer.alloc(png.length)]) {
    await assert.rejects(convert({ attachments: { readImage: () => ({ ref, data }) } }), { code: 'bad-request' })
  }
  assert.equal(uploads, 0)
  await assert.rejects(convert(local), { code: 'attachment-upload-failed', message: 'attachment-upload-failed' })
  assert.equal(uploads, 1)
})

test('explicit previews check encoded dimensions, media type and length, and only expose base64', async () => {
  for (const [mediaType, body] of [['image/png', png], ['image/jpeg', jpeg], ['image/webp', webp]]) {
    const preview = (changes = {}) => imagePreview({ async download(id, variant) {
      assert.equal(id, 'opaque')
      assert.equal(variant, 'thumb')
      return { ...meta, body, mediaType, size: body.length, ...changes }
    } }, hello, 'opaque', 'thumb')
    assert.deepEqual(await preview(), { mediaType, data: body.toString('base64') })
    for (const changes of [{ width: 1 }, { height: 2 }, { size: body.length - 1 }, { body: png, size: png.length, mediaType: 'image/jpeg' },
      { body: body.subarray(0, -2), size: body.length - 2 }]) {
      await assert.rejects(preview(changes), { code: 'bad-request' })
    }
    await assert.rejects(preview({ width: 513 }), { code: 'too-large' })
    await assert.rejects(preview({ mediaType: 'image/svg+xml' }), { code: 'not-supported' })
    await assert.rejects(preview({ size: 1025 }), { code: 'too-large' })
  }
  await assert.rejects(imagePreview(null, hello, 'id', 'unknown'), { code: 'bad-request' })
  await assert.rejects(imagePreview(null, { capabilities: [] }, 'id', 'full'), { code: 'not-supported' })
})
