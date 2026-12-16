import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkVendor } from './check-vendor.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tw-vendor-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await cp(new URL('../vendor', import.meta.url), root, { recursive: true })
  return root
}

test('vendor validation rejects missing runtime files and unexpected packaged data', async t => {
  const root = await fixture(t)
  const extra = join(root, 'companion-protocol', 'debug.log')
  await writeFile(extra, 'development log')
  await assert.rejects(checkVendor(root), /Unregistered vendor entry: .*debug\.log/)
  await rm(extra)
  await rm(join(root, 'channel-core', 'tokenworks_channel_core_bg.wasm'))
  await assert.rejects(checkVendor(root), /Missing vendor entries .*tokenworks_channel_core_bg\.wasm/)
})

test('updating the checksum alone cannot conceal unrelated changes to the desktop protocol patch', async t => {
  const root = await fixture(t)
  const file = join(root, 'companion-protocol', 'validation.js')
  await appendFile(file, '\n// unexpected change\n')
  await assert.rejects(checkVendor(root), /SHA-256 mismatch: companion-protocol\/validation\.js/)
  const path = join(root, 'VENDOR.json')
  const manifest = JSON.parse(await readFile(path))
  manifest.packages['companion-protocol'].files['validation.js'] = hash('sha256', await readFile(file))
  await writeFile(path, JSON.stringify(manifest))
  await assert.rejects(checkVendor(root), /Unrecorded protocol changes/)
})

test('a missing license notice and a non-loadable WASM with a matching digest block release', async t => {
  const root = await fixture(t)
  const path = join(root, 'VENDOR.json')
  const manifest = JSON.parse(await readFile(path))
  const core = manifest.packages['channel-core']
  const notice = core.rustDependencies.pop()
  await writeFile(path, JSON.stringify(manifest))
  await assert.rejects(checkVendor(root), /Third-party notices changed/)
  core.rustDependencies.push(notice)
  const file = 'tokenworks_channel_core_bg.wasm'
  await writeFile(join(root, 'channel-core', file), 'invalid wasm')
  core.files[file] = hash('sha256', 'invalid wasm')
  await writeFile(path, JSON.stringify(manifest))
  await assert.rejects(checkVendor(root), WebAssembly.CompileError)
})
