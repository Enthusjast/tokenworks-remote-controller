import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import nonceCases from './vectors/pairing-code-nonce.json' with { type: 'json' }
import leadingZero from './vectors/pairing-code-leading-zero.json' with { type: 'json' }
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 清单不能自行授权删除必要文件或加入一个新包。先核对目录，再加载 JS/WASM。
const required = {
  'channel-core': ['LICENSE', 'package.json', 'tokenworks_channel_core.js', 'tokenworks_channel_core_bg.wasm'],
  'companion-protocol': ['LICENSE', 'codec.js', 'index.js', 'package.json', 'state.js', 'types.js', 'validation.js'],
}
const digest = data => hash('sha256', data)

async function inventory(root, files, directories = []) {
  const remaining = new Set([...files, ...directories])
  for (const entry of await readdir(root, { withFileTypes: true })) {
    assert.ok(remaining.delete(entry.name), `Unregistered vendor entry: ${join(root, entry.name)}`)
    assert.ok(directories.includes(entry.name) ? entry.isDirectory() : entry.isFile(), `Invalid vendor entry: ${join(root, entry.name)}`)
  }
  assert.equal(remaining.size, 0, `Missing vendor entries in ${root}: ${[...remaining].join(', ')}`)
}

export async function checkVendor(root = fileURLToPath(new URL('../vendor', import.meta.url))) {
  await inventory(root, ['VENDOR.json'], Object.keys(required))
  const { source, packages, localChanges, toolchain } = JSON.parse(await readFile(join(root, 'VENDOR.json'), 'utf8'))
  assert.match(source.repository, /^https:\/\//)
  assert.match(source.commit, /^[a-f0-9]{40}$/)
  assert.match(source.artifactMirrorCommit, /^[a-f0-9]{40}$/)
  assert.deepEqual(Object.keys(packages).sort(), Object.keys(required))
  const changed = 'companion-protocol/validation.js'
  assert.deepEqual(Object.keys(localChanges), [changed], 'Missing or unexpected vendor patch')
  const patch = localChanges[changed]
  assert.equal(patch.baseCommit, source.commit, 'Review the local protocol change against this source revision')
  assert.match(patch.reason, /desktop/)
  assert.equal(patch.after, patch.before.replace("'harmony']", "'harmony', 'desktop']"))
  assert.notEqual(patch.after, patch.before)

  for (const [name, files] of Object.entries(required)) {
    const pkg = packages[name]
    assert.equal(pkg.license, 'MIT')
    assert.deepEqual(Object.keys(pkg.files).sort(), files, `Unexpected file list in vendor manifest: ${name}`)
    await inventory(join(root, name), files)
    for (const file of files) {
      const bytes = await readFile(join(root, name, file))
      const path = `${name}/${file}`
      assert.equal(digest(bytes), pkg.files[file], `SHA-256 mismatch: ${path}`)
      if (file === 'LICENSE') assert.match(bytes.toString(), /^MIT License\s+Copyright/)
      if (path === changed) {
        const text = bytes.toString()
        assert.ok(text.includes(patch.after), 'Local desktop protocol change is missing')
        assert.equal(digest(text.replace(patch.after, patch.before)), patch.reconstructedSha256, 'Unrecorded protocol changes')
      }
    }
  }

  const { rustDependencies, rustDependenciesSha256 } = packages['channel-core']
  assert.equal(digest(JSON.stringify(rustDependencies)), rustDependenciesSha256, 'Third-party notices changed')
  assert.ok(rustDependencies.every(dep => dep.name && dep.version && dep.license && dep.repository))
  assert.ok(rustDependencies.some(dep => dep.name === 'wasm-bindgen' && dep.version === toolchain.wasmBindgen))
  const require = createRequire(join(root, 'VENDOR.json'))
  const core = require('./channel-core/tokenworks_channel_core.js')
  // Upstream channel-core v2 vectors: two distinct challenges for one handshake, plus zero padding.
  for (const { handshakeHash, devicePublicKey, cases } of [nonceCases, { ...leadingZero, cases: [leadingZero] }]) {
    for (const { pairingNonce, pairingCode } of cases) {
      assert.equal(core.pairingCode(Buffer.from(handshakeHash, 'hex'), Buffer.from(devicePublicKey, 'hex'), Buffer.from(pairingNonce, 'hex')), pairingCode)
    }
  }
}

if (import.meta.main) await checkVendor()
