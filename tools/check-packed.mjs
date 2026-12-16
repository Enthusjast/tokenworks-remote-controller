import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import pkg from '../package.json' with { type: 'json' }
import { checkVendor } from './check-vendor.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

export async function checkPacked(installed) {
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  for (const key of ['name', 'version', 'main', 'exports', 'dsh', 'engines', 'dependencies', 'peerDependencies', 'peerDependenciesMeta']) {
    assert.deepEqual(manifest[key], pkg[key], `Unexpected packed package.json ${key}`)
  }
  // 仅允许入口可达的模块，而不是放行 lib 目录下的任意调试脚本、日志或临时文件。
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: ['.', './typert', './probe'].map(key => pkg.exports[key]),
    bundle: true, platform: 'node', packages: 'external', format: 'esm', target: 'node24',
    outdir: 'out', write: false, metafile: true,
  })
  const expected = new Set(['README.md', 'LICENSE', 'cordis.patch.yml', 'lib/client.js',
    ...Object.keys(metafile.inputs).filter(path => path.startsWith('lib/'))])
  for (const file of await readdir(installed, { recursive: true, withFileTypes: true })) {
    if (file.isDirectory()) continue
    const path = relative(installed, join(file.parentPath, file.name)).split(sep).join('/')
    assert.ok(file.isFile(), `Invalid package entry: ${path}`)
    if (path === 'package.json' || path.startsWith('node_modules/')) continue
    const declaration = path.endsWith('.d.ts') && Object.hasOwn(metafile.inputs, path.replace(/\.d\.ts$/, '.js'))
    assert.ok(path.startsWith('vendor/') || expected.delete(path) || declaration, `Unwanted package entry: ${path}`)
    const bytes = await readFile(join(installed, path))
    assert.ok(bytes.equals(await readFile(join(root, path))), `Packed contents differ: ${path}`)
  }
  assert.equal(expected.size, 0, `Missing package entries: ${[...expected].join(', ')}`)
  await checkVendor(join(installed, 'vendor'))
}
