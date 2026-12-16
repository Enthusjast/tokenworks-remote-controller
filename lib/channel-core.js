// 加载 vendor 里的通道库（Rust 编成的 Wasm，wasm-bindgen 的 Node 产物）。不用任何 JS 实现的 Noise。
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
let core

export function channelCore() {
  core ??= require('../vendor/channel-core/tokenworks_channel_core.js')
  return core
}
