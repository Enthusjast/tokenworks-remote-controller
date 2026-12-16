import { analyzeMetafile, build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }

const args = new Set(process.argv.slice(2))
const check = args.delete('--check')
const analyze = args.delete('--analyze')
if (args.size) throw new Error('Usage: node tools/build-client-bundles.mjs [--check] [--analyze]')
const budget = 200_000
const root = fileURLToPath(new URL('..', import.meta.url))
const artifact = new URL('../lib/client.js', import.meta.url)
const result = await build({
  absWorkingDir: root, entryPoints: ['src/client.ts'], bundle: true, platform: 'browser',
  format: 'cjs', target: 'es2022', minify: true, write: false, metafile: true,
  loader: { '.css': 'text' }, external: ['react', 'react/*', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;` },
  footer: { js: 'return module.exports;}});' },
})
const text = result.outputFiles[0].text.replace(/[ \t]+$/gm, '')
const size = Buffer.byteLength(text)
console.log(`lib/client.js: ${size} bytes (budget: ${budget})`)
if (analyze) console.log(await analyzeMetafile(result.metafile))
if (check || !analyze) {
  if (size > budget) throw new Error('lib/client.js exceeds its budget; run npm run analyze')
  if (!check) await writeFile(artifact, text)
  else if ((await readFile(artifact, 'utf8')).replace(/\r\n/g, '\n') !== text) throw new Error('lib/client.js is stale; run npm run build')
}
