// @ts-check
import * as z from 'zod/mini'
export const SERVICE = 'tokenworksRemoteController'
export const PACKAGE = '@ustc/tokenworks-remote-controller'
const text = z.string()
const id = z.string().check(z.minLength(1), z.maxLength(1024))
const number = z.int().check(z.gte(0))
const bool = z.boolean()
const scope = z.uuid()
const hostId = z.string().check(z.regex(/^[\w-]{43}$/))
const phase = z.enum(['idle', 'discovering', 'connecting', 'pairing', 'connected', 'reconnecting', 'offline', 'failed', 'revoked'])
const problem = z.object({ code: text, stage: text, retryable: bool, status: z.optional(number), detail: z.optional(text), retryAfterMs: z.optional(number) })
const pairingCode = z.string().check(z.regex(/^\d{6}$/))
const metrics = z.record(text, z.number())
const failures = z.optional(z.array(z.object({ stage: text, code: text })))
const summary = { id, title: text, workspaceId: id, updatedAt: number }
const mirrored = z.object({ ...summary, localId: id, model: text, state: text, workspaceTitle: text, hasMore: bool,
  issues: z.array(z.object({ code: id, requestId: z.optional(id) })), upload: z.optional(z.object({ completed: number, total: number })) })
const connection = z.object({
  scope, hostId: id, hostName: text, phase, pairingCode: z.optional(pairingCode), pairingExpiresAt: z.optional(number),
  problem: z.optional(problem), connectedAt: z.optional(number), workspaces: z.array(id), metrics,
  mirror: z.object({ state: z.enum(['syncing', 'ready', 'partial', 'failed', 'paused', 'disabled']), loaded: number, total: number,
    subscriptions: number, capabilities: z.array(text), sessions: z.array(mirrored), problem: z.optional(text), failures, lastSyncAt: z.optional(number) }),
})
const item = { id, sessionId: id, sessionTitle: text, connection: scope, createdAt: z.optional(number) }
const approval = z.object({ ...item, toolName: text, title: text, reason: text, detail: text, category: z.optional(text),
  desktopOnlyReason: z.optional(text), block: z.optional(text) })
const question = z.object({ ...item, late: bool, questions: z.array(z.object({
  id, question: text, detail: text, multiSelect: bool, allowCustom: bool,
  options: z.array(z.object({ id, label: text, description: z.optional(text) })),
})) })
const attempt = z.object({ mode: z.enum(['manual', 'loopback']), expiresAt: number })
const account = z.object({ signedIn: bool, name: text })
export const viewSchema = z.object({
  scope, revision: number, phase, problem: z.optional(problem),
  hosts: z.array(z.object({ id, name: text, online: bool, lastSeenAt: z.nullable(number), automatic: bool,
    trust: z.enum(['unknown', 'trusted', 'revoked']), lastConnected: z.optional(number) })),
  hostId: z.optional(id), hostName: z.optional(text), pairingCode: z.optional(pairingCode), connections: z.array(connection),
  reportedPlatform: z.enum(['desktop', 'android']), deviceName: text, refreshing: bool, maxConnections: number,
  discoveryMs: number, account: z._default(account, { signedIn: false, name: '' }), loginAttempt: z.optional(attempt),
  loginProblem: z.optional(text), invalidField: z.optional(text), development: z.optional(bool),
  approvals: z._default(z.array(approval), []), questions: z._default(z.array(question), []),
  inactive: z._default(z.array(z.object({ id, title: text })), []),
  localWorkspaces: z._default(z.array(id), []),
})
const answer = z.strictObject({ questionId: id, selected: z.array(id).check(z.maxLength(100)), custom: z.optional(z.string().check(z.maxLength(8192))) })
const done = z.object({})
const opened = z.object({ sessionId: id })
const historyItem = z.object({ seq: number, kind: text, text, images: z.array(z.object({ attachmentId: id, name: text })) })
const diagnostic = z.object({ version: text, platform: text, storage: text, guard: bool, preferences: bool, revocation: z.optional(text),
  ok: bool, discovered: z.optional(number), verified: z.optional(number),
  steps: z.array(z.object({ stage: text, status: z.optional(number), code: z.optional(text) })),
  links: z.array(z.object({ phase, problem: z.optional(text), mirror: text, failures, subscriptions: number, metrics })) })

// Parameter order is also the gateway's SRC signature. Derive the client methods from these exact tuples.
export const endpoints = /** @type {const} */ ({
  view: [[['after', z.int().check(z.gte(-1))]], z.nullable(viewSchema)],
  signIn: [[], z.object({ manual: bool })],
  complete: [[['scope', scope], ['callbackLink', z.string().check(z.minLength(1), z.maxLength(4096))]], done],
  signOut: [[['scope', scope]], done],
  resetLogin: [[['scope', scope]], done],
  cancelLogin: [[['scope', scope]], done],
  reopenLogin: [[['scope', scope]], done],
  refresh: [[['scope', scope]], done],
  connect: [[['scope', scope], ['hostId', hostId]], done],
  disconnect: [[['scope', scope], ['hostId', hostId]], done],
  automatic: [[['scope', scope], ['hostId', hostId], ['enabled', bool]], done],
  forget: [[['scope', scope], ['hostId', hostId]], done],
  cleanWorkspace: [[['scope', scope], ['workspaceId', id]], done],
  diagnostics: [[['scope', scope]], diagnostic],
  resync: [[['connection', scope]], done],
  models: [[['connection', scope]], z.array(z.object({ id, label: text }))],
  selectModel: [[['connection', scope], ['sessionId', id], ['modelId', id]], done],
  startSession: [[['request', z.strictObject({ workspaceId: id })]], z.union([z.strictObject({ remote: z.literal(false) }), z.strictObject({ remote: z.literal(true), sessionId: id })])],
  openSession: [[['connection', scope], ['sessionId', id]], opened],
  search: [[['connection', scope], ['query', z.string().check(z.minLength(1), z.maxLength(512))]], z.array(z.object(summary))],
  history: [[['connection', scope], ['sessionId', id], ['beforeSeq', z.nullable(z.int().check(z.gte(1)))]], z.object({ items: z.array(historyItem), hasMore: bool })],
  image: [[['connection', scope], ['sessionId', id], ['attachmentId', id], ['variant', z.enum(['thumb', 'full'])]], z.object({ mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']), data: text })],
  retry: [[['connection', scope], ['sessionId', id], ['requestId', id]], done],
  decide: [[['connection', scope], ['id', id], ['decision', z.enum(['allow-once', 'reject'])]], done],
  answer: [[['connection', scope], ['id', id], ['answers', z.array(answer).check(z.minLength(1), z.maxLength(100))]], done],
  inboundProbe: [[['request', z.strictObject({ sessionId: id, workspaceId: id, countNative: z.optional(bool) })]],
    z.object({ list: z.array(id), workspaces: z.array(id), events: text, cancel: text, create: text,
      native: z.optional(z.object({ approvals: z.array(text), questions: z.array(text), installed: bool })) })],
})
/** @param {string} name @param {import('@deepseek-ai/dsh-typert-protocol').TypertSchema} schema @returns {import('@deepseek-ai/dsh-typert-protocol').TypertCodec} */
const codec = (name, schema) => ({ mode: 'strict', create: () => schema, typeSymbol: `${PACKAGE}#${name}` })
/** @type {readonly import('@deepseek-ai/dsh-typert-protocol').InvocationDescriptor[]} */
export const descriptors = Object.entries(endpoints).map(([method, [args, result]]) => ({
  id: `${PACKAGE}#${SERVICE}/${method}`, service: SERVICE, namespace: SERVICE, method,
  parameters: args.map(([name, schema]) => ({ name, wire: name, source: 'json', codec: codec(name, schema) })),
  result: codec(`${method}Result`, result), invocation: { kind: 'direct' }, sourceLocation: { file: 'lib/index.js', line: 1, column: 1 },
}))
