// Keep both source checkouts read-only. Only the temporary compatibility fixture accepts desktop.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const { TOKENWORKS_MOBILE: mobile, TOKENWORKS_BRIDGE: desktop, TOKENWORKS_LEGACY_BRIDGE: legacy } = process.env
if (!mobile || !legacy) throw new Error('Set TOKENWORKS_MOBILE and TOKENWORKS_LEGACY_BRIDGE as documented in docs/testing.md')
const directory = await mkdtemp(join(tmpdir(), 'twrc-integration-'))
const env = { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory, TOKENWORKS_MOBILE: directory }
const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, env, stdio: 'inherit' })
async function copy(source, target, paths) {
  await mkdir(target, { recursive: true })
  for (const path of paths) await cp(join(source, path), join(target, path), { recursive: true })
}
try {
  const relay = join(directory, 'server/relay')
  await copy(join(resolve(mobile), 'server/relay'), relay, ['src', 'package.json', 'package-lock.json', 'tsconfig.json'])
  run(relay, process.env.npm_execpath, 'ci', '--ignore-scripts', '--no-fund', '--no-audit')
  run(relay, join(relay, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json')
  const paths = ['package.json', 'lib', 'vendor', 'test/helpers']
  env.TOKENWORKS_LEGACY_BRIDGE = join(directory, 'legacy')
  env.TOKENWORKS_BRIDGE = join(directory, 'desktop')
  await copy(resolve(legacy), env.TOKENWORKS_LEGACY_BRIDGE, paths)
  await copy(resolve(desktop || legacy), env.TOKENWORKS_BRIDGE, paths)
  if (!desktop) {
    console.log('Testing a temporary desktop-capability fixture, not an upstream desktop release.')
    for (const [file, constant] of [['lib/secure-connection.js', 'PLATFORMS'], ['vendor/companion-protocol/validation.js', 'CLIENT_PLATFORMS']]) {
      const path = join(env.TOKENWORKS_BRIDGE, file)
      const source = await readFile(path, 'utf8')
      const platforms = `const ${constant} = new Set(['android', 'ios', 'harmony'])`
      assert.ok(source.includes(platforms), `Unsupported legacy fixture: ${file}. Provide TOKENWORKS_BRIDGE.`)
      await writeFile(path, source.replace(platforms, platforms.replace("'harmony']", "'harmony', 'desktop']")))
    }
  }
  const tests = (await readdir('test/integration')).filter(file => file.endsWith('.test.js')).map(file => join('test/integration', file))
  assert.ok(tests.length)
  run(process.cwd(), '--test', '--test-timeout=20000', ...tests)
} finally { await rm(directory, { recursive: true, force: true }) }
