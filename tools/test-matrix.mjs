import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import lock from '../package-lock.json' with { type: 'json' }
import { checkPacked } from './check-packed.mjs'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const legacy = '0.2.2-rc.5'
const current = '0.3.0-rc.1'
const legacyLock = join(root, 'tools/package-lock.legacy.json')
const save = (dir, manifest) => writeFile(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
const installFlags = ['--ignore-scripts', '--no-audit', '--no-fund', '--strict-peer-deps']

function npm(cwd, version, args, capture = false) {
  const cli = process.env.npm_execpath
  return execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, {
    cwd, env: { ...process.env, TOKENWORKS_DSH_VERSION: version },
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8',
  })
}

function dependencies(version) {
  const deps = { ...pkg.devDependencies }
  for (const key of Object.keys(deps)) if (key.startsWith('@deepseek-ai/dsh-')) deps[key] = version
  if (version === legacy) {
    delete deps['@deepseek-ai/dsh-session-data']
    delete deps['@deepseek-ai/dsh-session-store']
    Object.assign(deps, { '@deepseek-ai/cordis': '4.1.0', '@types/react': '18.3.32', react: '18.3.1', zod: '4.4.3' })
  }
  return deps
}

async function testSource(temp, version) {
  if (version === current) {
    npm(root, version, ['test'])
    return
  }
  const dir = join(temp, `source-${version}`)
  await mkdir(dir)
  // 不在开发目录切换 SDK，也不拿旧 Zod 构建的客户端覆盖规范产物。
  for (const path of ['lib', 'src', 'tools', 'test', 'vendor', 'tsconfig.json', 'tsconfig.host.json', 'cordis.patch.yml']) {
    await cp(join(root, path), join(dir, path), { recursive: true })
  }
  await save(dir, { ...pkg, devDependencies: dependencies(version) })
  if (version === legacy) await copyFile(legacyLock, join(dir, 'package-lock.json'))
  npm(dir, version, [version === legacy ? 'ci' : 'install', ...installFlags])
  npm(dir, version, ['run', 'check:types'])
  npm(dir, version, ['run', 'analyze'])
  npm(dir, version, ['test'])
}

async function testConsumer(temp, archive, version) {
  const dir = join(temp, `consumer-${version}`)
  await mkdir(dir)
  const deps = dependencies(version)
  const runtime = Object.fromEntries(Object.entries(deps).filter(([key]) => key.startsWith('@deepseek-ai/') || key === 'react' || key === 'zod'))
  // 独立消费者没有源码或开发依赖。沿用对应 SDK 的传递依赖锁；ws 必须从压缩包依赖安装。
  if (version === current || version === legacy) {
    await copyFile(version === current ? join(root, 'package-lock.json') : legacyLock, join(dir, 'package-lock.json'))
  }
  // The desktop supplies its UI registry. Standalone consumers must bundle the actual React controls,
  // not require the legacy Node entry, which imports uncompiled CSS and the entire markdown stack.
  await save(dir, { name: 'controller-consumer', private: true, type: 'module', dependencies: { ...runtime, clsx: '2.1.1' } })
  npm(dir, version, ['install', ...installFlags, archive])
  const installed = join(dir, 'node_modules', pkg.name)
  await checkPacked(installed)
  const primitives = '@deepseek-ai/dsh-client-ui-primitives'
  const prefix = version === legacy ? 'src' : 'src/client'
  const controls = ['Button', 'Input', 'Tag'].map(name => `export { ${name} } from '${primitives}/${prefix}/${name}.tsx'`)
  await build({
    absWorkingDir: dir, stdin: { contents: controls.join('\n'), resolveDir: dir }, outfile: 'controls.cjs',
    bundle: true, platform: 'browser', external: ['react', 'react/*'], format: 'cjs', jsx: 'automatic',
    loader: { '.module.css': 'local-css' },
  })
  await copyFile(join(root, 'tools/packed-smoke.mjs'), join(dir, 'packed-smoke.mjs'))
  const run = (...args) => execFileSync(process.execPath, args, {
    cwd: dir, stdio: 'inherit', env: { ...process.env, TOKENWORKS_DSH_VERSION: version, DSH_HOME: join(dir, 'home') },
  })
  run('packed-smoke.mjs', pkg.version, version)
  // 原测试的 ../lib/* 相对导入必须指向刚安装的包，而不是检出的代码。
  const gatewayTest = 'test/gateway-signature.test.js'
  await cp(join(root, gatewayTest), join(installed, gatewayTest))
  run('--test', join(installed, gatewayTest))
}

async function main(temp, args) {
  if (args.length === 1 && args[0] === '--lock-legacy') {
    await save(temp, { ...pkg, devDependencies: dependencies(legacy) })
    npm(temp, legacy, ['install', '--package-lock-only', ...installFlags])
    await copyFile(join(temp, 'package-lock.json'), legacyLock)
    return
  }
  const packOnly = args.length === 1 && args[0] === '--pack-only'
  let versions = packOnly ? [current] : args.length ? args : [legacy, current]
  if (args.length === 1 && args[0] === 'next') {
    const published = JSON.parse(npm(root, current, ['view', '@deepseek-ai/dsh-agent', 'versions', '--json'], true))
    const stable = published.filter(version => /^0\.3\.\d+$/.test(version)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
    if (!stable.length) {
      console.log('No stable 0.3.x SDK has been published yet; no forward-compatibility result.')
      return
    }
    versions = [stable.at(-1)]
  } else if (new Set(versions).size !== versions.length || versions.some(version => ![legacy, current].includes(version))) {
    throw new Error(`Usage: npm run test:matrix -- [${legacy} | ${current} | next]`)
  }
  assert.equal(pkg.devDependencies['@deepseek-ai/dsh-agent'], current)
  for (const [version, metadata] of [[current, lock], [legacy, JSON.parse(await readFile(legacyLock))]]) {
    const entry = metadata.packages['']
    assert.equal(metadata.version, pkg.version)
    assert.equal(entry.version, pkg.version)
    assert.deepEqual(entry.devDependencies, dependencies(version), `Stale ${version} SDK lock`)
    for (const key of ['engines', 'dependencies', 'peerDependencies', 'peerDependenciesMeta']) {
      assert.deepEqual(entry[key], pkg[key], `Stale ${version} lock: ${key}`)
    }
  }
  npm(root, current, ['run', 'check']) // 先验证现有客户端；npm pack 的 prepack 才能重新生成它。
  const client = join(root, 'lib/client.js')
  const digest = hash('sha256', (await readFile(client, 'utf8')).replace(/\r\n/g, '\n'))
  if (!packOnly) for (const version of versions) {
    console.log(`Testing source against DSH ${version}`)
    await testSource(temp, version)
  }
  npm(root, current, ['pack', '--pack-destination', temp])
  assert.equal(hash('sha256', await readFile(client)), digest, 'The prepack build did not reproduce the checked client')
  const archives = (await readdir(temp)).filter(name => name.endsWith('.tgz'))
  assert.equal(archives.length, 1)
  for (const version of versions) {
    console.log(`Testing ${archives[0]} installed against DSH ${version}`)
    await testConsumer(temp, join(temp, archives[0]), version)
  }
}

const temp = await mkdtemp(join(tmpdir(), 'tw-matrix-'))
try { await main(temp, process.argv.slice(2)) }
finally { await rm(temp, { recursive: true, force: true }) }
