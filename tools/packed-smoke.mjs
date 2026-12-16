// 由 test-matrix 复制到临时消费者根目录，所有包名从该目录解析。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import Plugin from '@ustc/tokenworks-remote-controller'
import typert from '@ustc/tokenworks-remote-controller/typert'
import { probe } from '@ustc/tokenworks-remote-controller/probe'
import pkg from '@ustc/tokenworks-remote-controller/package.json' with { type: 'json' }
import agent from '@deepseek-ai/dsh-agent/package.json' with { type: 'json' }

assert.equal(pkg.version, process.argv[2])
assert.equal(agent.version, process.argv[3])
assert.equal(typeof Plugin, 'function')
assert.equal(typeof probe, 'function')
assert.equal(typert.package, pkg.name)
assert.equal(typert.face, 'host')
assert.ok(typert.invocations.some(item => item.method === 'connect'))
const registrations = []
globalThis.window = { __ModuleLoader__: { load: entry => registrations.push(entry) } }
await import('@ustc/tokenworks-remote-controller/client')
assert.deepEqual(registrations.map(entry => entry.id), [pkg.name])
const require = createRequire(import.meta.url)
const controls = require('./controls.cjs')
for (const name of ['Button', 'Input', 'Tag']) assert.ok(controls[name])
const client = registrations[0].factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? controls : require(id))
assert.equal(typeof client.apply, 'function')
assert.ok(client.inject.includes('remote'))
