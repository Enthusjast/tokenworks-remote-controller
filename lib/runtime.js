// @ts-check
import { randomUUID } from 'node:crypto'

/** @typedef {'connecting'|'pairing'|'connected'|'reconnecting'|'offline'|'failed'|'revoked'} Phase */
/** @typedef {{code:string,stage:string,status?:number,detail?:string,retryAfterMs?:number}} Problem */
/** @typedef {{id:string,name:string,online:boolean,lastSeenAt:number|null,registered:Set<string>,channelKey:Uint8Array}} Target */
/** @typedef {{ metrics?:Record<string,number>, close(reason?:Error):void }} Transport */
/** @typedef {{ stopped:boolean, stop():Promise<void>, pause?():void|Promise<void>, status?():object }} Mirror */

/** One identity and one target. Never recycle an authorization scope across a new link. */
export class ConnectionRuntime {
  life = new AbortController()
  scope = randomUUID()
  /** @type {Phase} */ phase = 'connecting'
  /** @type {Problem|undefined} */ problem
  /** @type {string|undefined} */ code
  /** @type {number|undefined} */ pairingExpiresAt
  /** @type {number|undefined} */ connectedAt
  /** @type {Transport|undefined} */ channel
  /** @type {Mirror|undefined} */ mirror
  /** @type {string|undefined} */ mirrorProblem
  /** @type {Promise<void>|undefined} */ running
  /** @type {AbortController|undefined} */ wake
  paired = false
  /** @type {Record<string,number>} */ metrics = { reconnect_attempts: 0 }
  /** @param {Target} target @param {string} namespace */
  constructor(target, namespace) {
    this.id = target.id
    this.name = target.name
    this.namespace = namespace
  }

  /** @param {Error} reason */
  stop(reason) {
    this.life.abort(reason)
    this.wake?.abort()
    return this.running ?? Promise.resolve()
  }
}

/** Shared by all targets: a slow host cannot trigger unbounded simultaneous publications. */
export function scheduler(limit = 4) {
  let active = 0
  /** @type {Array<()=>void>} */ const queue = []
  /** @template T @param {()=>Promise<T>} work @returns {Promise<T>} */
  return async function schedule(work) {
    if (active >= limit) await new Promise(resolve => queue.push(() => resolve(undefined)))
    else active++
    try { return await work() }
    finally {
      const next = queue.shift()
      if (next) next()
      else active--
    }
  }
}

