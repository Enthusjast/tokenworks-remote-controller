// 不假定客户端的围栏、反斜杠和行内代码规则；在任何上下文中都不能拼出图片或原始资源标签。
const LOADERS = 'img image svg iframe video audio source object embed link input style base meta script frame track picture body'.split(' ')
const PREFIXES = new Set(['<'])
for (const tag of LOADERS) {
  for (let i = 1; i <= tag.length; i++) PREFIXES.add(`<${tag.slice(0, i)}`)
}
const LOADER = new RegExp(`<(?=(?:${LOADERS.join('|')})\\b)`, 'gi')
const TAIL = /!$|<[a-z]{0,7}$/i

/** 一次性中和。流式与历史重放使用同一策略，保留普通代码中的 ! 和 <。 */
export function inertImages(source) {
  return source.replace(/!\[/g, '！[').replace(LOADER, '&lt;')
}

/** 只保留尚无法判定的末尾前缀；结束时单独判断完整但还没遇到单词边界的标签名。 */
export function createInertStream() {
  let pending = ''
  return {
    push(chunk) {
      const text = pending + chunk
      const tail = TAIL.exec(text)?.[0]
      pending = tail && (tail === '!' || PREFIXES.has(tail.toLowerCase())) ? tail : ''
      return inertImages(pending ? text.slice(0, -pending.length) : text)
    },
    flush() {
      const text = inertImages(pending)
      pending = ''
      return text
    },
  }
}
