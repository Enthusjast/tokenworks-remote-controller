import type { endpoints } from '../lib/contract.js'
import type { infer as Infer } from 'zod/mini'

export type Result<T> = { ok: true; value: T } | { ok: false; error: { code?: string; message?: string } }
type Args<P extends readonly (readonly [string, unknown])[]> = { -readonly [K in keyof P]: Infer<P[K][1]> }
type Operations = Omit<typeof endpoints, 'inboundProbe'>
export type Remote = {
  [K in keyof Operations]: (...args: Args<Operations[K][0]>) => Promise<Result<Output<K>>>
}
export type StartSession = Remote['startSession']
export type View = NonNullable<Output<'view'>>
export type Connection = View['connections'][number]
export type Session = Connection['mirror']['sessions'][number]
export type Output<K extends keyof Operations> = Infer<Operations[K][1]>
