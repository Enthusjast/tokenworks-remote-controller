import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { Context } from '@deepseek-ai/cordis'
import test from 'node:test'
import { SERVICE, descriptors, viewSchema } from '../lib/contract.js'
import Plugin from '../lib/index.js'

// 网关在没有严格定义时走 SRC 回退：它按 Function.prototype.toString 读原型方法的参数表，
// 参数必须是唯一标识符（不能有默认值、解构或剩余参数），否则报 gateway/signature-invalid。
test('the real gateway SRC fallback accepts every endpoint signature', async t => {
  const ctx = new Context()
  const registry = ctx.plugin(TypertRegistry)
  ctx.provide('remoteAccess', { async decide() { return { kind: 'allow' } } })
  ctx.provide('desktopServices', { async secureStorageStatus() { return { available: true } } })
  await registry.inertia
  const gatewayFiber = ctx.plugin(TypertGatewayService)
  t.after(() => gatewayFiber.dispose())
  await gatewayFiber.inertia
  const dataDirectory = await mkdtemp(join(tmpdir(), 'twrc-gateway-'))
  t.after(() => rm(dataDirectory, { recursive: true, force: true }))
  const fiber = ctx.plugin(Plugin, { dataDirectory })
  t.after(() => fiber.dispose())
  await fiber.inertia
  const gateway = ctx.get('typertGateway')
  assert.ok(gateway, 'the real gateway service is mounted')
  const read = kind => gateway.invoke({ namespace: SERVICE, method: 'view', args: { after: -1 },
    peer: { id: kind, ctx, principal: { kind }, signal: new AbortController().signal } })
  assert.equal(viewSchema.parse(await read('owner')).account.signedIn, false)
  await assert.rejects(read('delegated'), { code: 'tokenworks-remote-controller/forbidden' })

  for (const descriptor of descriptors) {
    const endpoint = `${SERVICE}/${descriptor.method}`
    assert.equal(ctx.typert.local.get(endpoint), undefined, `${endpoint} has no strict definition, so the gateway must use the SRC fallback`)
    const resolved = gateway.resolveDescriptor(SERVICE, descriptor.method, endpoint)
    assert.deepEqual(resolved.parameters.map(parameter => parameter.name), descriptor.parameters.map(parameter => parameter.name), endpoint)
    assert.deepEqual(resolved.parameters.map(parameter => parameter.wire), descriptor.parameters.map(parameter => parameter.wire), endpoint)
  }
})
