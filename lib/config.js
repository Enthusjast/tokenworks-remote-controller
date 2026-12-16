// @ts-check
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'

const text = z.string().trim().min(1)
const address = z.url().refine(value => {
  const url = new URL(value)
  return !url.username && !url.password && !url.hash && !url.search && (url.protocol === 'https:' ||
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
})
const settings = z.object({
  loginClient: z.enum(['mobile', 'host']).default('mobile'),
  reportedPlatform: z.enum(['desktop', 'android']).default('desktop'),
  deviceName: text.refine(name => [...name].length <= 64 && !/[\u0000-\u001f\u007f]/.test(name)).default([...hostname().trim()].slice(0, 64).join('') || 'TokenWorks Desktop'),
  callbackPort: z.int().min(0).max(65535).default(0),
  issuer: address.optional(), clientId: text.optional(), profileId: text.optional(),
  scopes: z.array(text.regex(/^\S+$/)).min(1).optional(), resource: text.max(256).optional(),
  bootstrapUrl: address.optional(), redirectUri: z.union([z.literal('loopback'), address]).optional(),
  mirrorSessions: z.boolean().default(true), development: z.boolean().default(false),
  dataDirectory: text.default(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'tokenworks-remote-controller')),
  historyLimit: z.int().min(1).max(50).default(50),
  syncConcurrency: z.int().min(1).max(8).default(4),
  maxConnections: z.int().min(1).max(8).default(4),
}).superRefine((value, ctx) => {
  const invalid = (/** @type {string} */ field) => ctx.addIssue({ code: 'custom', path: [field], message: 'invalid-configuration' })
  if (value.loginClient === 'host' && Boolean(value.issuer) !== Boolean(value.clientId)) invalid('clientId')
  if (value.development && !value.bootstrapUrl?.startsWith('http://')) invalid('bootstrapUrl')
  if (!value.development) for (const field of /** @type {const} */ (['bootstrapUrl', 'issuer', 'redirectUri'])) {
    if (value[field]?.startsWith('http:')) invalid(field)
  }
  if (value.bootstrapUrl && !new URL(value.bootstrapUrl).pathname.endsWith('/bootstrap')) invalid('bootstrapUrl')
})

/** @param {unknown} input */
export function parseConfig(input) {
  const parsed = settings.safeParse(input)
  const config = parsed.success ? parsed.data : settings.parse({})
  config.dataDirectory = resolve(config.dataDirectory, config.development ? 'development' : '.')
  return { config, invalid: parsed.success ? undefined : parsed.error.issues[0]?.path[0]?.toString() ?? 'config' }
}
