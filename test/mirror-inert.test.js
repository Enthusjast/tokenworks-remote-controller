import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import test from 'node:test'
import { createInertStream } from '../lib/markdown-inert.js'
import { MirrorAgent } from '../lib/mirror.js'

const push = chunks => { const stream = createInertStream(); return chunks.map(chunk => stream.push(chunk)).join('') + stream.flush() }

test('an image split across deltas can never reassemble', () => {
  for (const chunks of [
    ['![a](http://evil.example/x', '.png)'],
    ['!', '[a](http://evil.example/x.png)'],
    ['![a](<http://evil.example/x', '.png>)'],
    ['![a][ref]', '\n\n[ref]: http://evil.example/x.png'],
    ['![', 'a](http://evil.example/x.png)'],
  ]) {
    const text = push(chunks)
    assert.ok(!text.includes('!['), `image syntax survived: ${JSON.stringify(text)}`)
  }
})

test('raw HTML that can load resources is neutralised, including across deltas', () => {
  for (const chunks of [
    ['<img src="http://evil.example/x.png">'],
    ['<im', 'g src="http://evil.example/x.png">'],
    ['<', 'img src="http://evil.example/x.png">'],
    ['<svg><image href="http://evil.example/x.png"/></svg>'],
    ['<style>body{background:url(http://evil.example/x.png)}</style>'],
  ]) {
    const text = push(chunks)
    assert.ok(!/<(?:img|image|svg|style|iframe|video|audio|source|object|embed|link|input|base|meta)\b/i.test(text), `loader tag survived: ${JSON.stringify(text)}`)
  }
})

test('ordinary text is untouched; dangerous tokens inside code fences are neutralised too', () => {
  assert.equal(push(['普通文本 with a [link](http://example.com) and 2 < 3']), '普通文本 with a [link](http://example.com) and 2 < 3')
  assert.equal(push(['```md\n', 'const a = 1\n', '```\n']), '```md\nconst a = 1\n```\n')
  // 围栏不再透传：插件无法保证渲染器的围栏规则一致，也不跟踪跨段的结束围栏。
  assert.ok(!push(['```md\n', '![a](http://evil.example/x.png)\n', '```\n']).includes('!['))
  // 转义的图片写法也一并中和：镜像这条路径宁可多改一个字符，也不让客户端拼出图片。
  assert.ok(!push(['转义 \\![a](x) 不是图片']).includes('!['))
})

test('a closing fence split across deltas cannot open an unfiltered region', () => {
  for (const chunks of [
    ['```\n', '![a](http://evil.example/x.png)\n', '``', '`\n后续 ![b](http://evil.example/y.png)\n'],
    ['~~~md\n', '正文\n', '~', '~\n后续 ![b](http://evil.example/y.png)\n'],
    ['```\n', '正文\n', '`', '``\n后续 <img src="http://evil.example/y.png">\n'],
    ['```\n', '正文\n', '```\n后续 ![b](http://evil.example/y.png)\n'],
    ['```\n', '正文\n', '``', '` 结尾\n后续 ![b](http://evil.example/y.png)\n'],
  ]) {
    const text = push(chunks)
    assert.ok(!text.includes('!['), `image syntax survived: ${JSON.stringify(text)}`)
    assert.ok(!/<img\b/i.test(text), `loader tag survived: ${JSON.stringify(text)}`)
  }
})

function mirror() {
  const frames = []
  const appended = []
  // 真实上下文：镜像 Agent 用 createScope 建自己的作用域，桩上下文没有 plugin()。
  const ctx = new Context()
  ctx.on('agent/assistant-stream', payload => frames.push(payload.frame))
  const session = { append(type, data, options) { const event = { type, data, options, seq: appended.length + 1 }; appended.push(event); return event } }
  const agent = new MirrorAgent({ id: 's1', session, ctx, source: { async prompt() {}, async cancel() {} } })
  const deltas = () => frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text)
  const committed = () => appended.filter(event => event.type === 'assistant/message').map(event => event.data.message.content.map(part => part.text).join(''))
  return { agent, deltas, committed, appended, ctx }
}

test('the mirror streams and commits inert text for a remote image', () => {
  const { agent, deltas, committed } = mirror()
  agent.applyItem({ kind: 'assistant-message', id: 'a1', rev: 1, text: '', streaming: true })
  agent.applyDelta({ id: 'a1', n: 0, append: '看图 ![a](http://evil.example/x' })
  agent.applyDelta({ id: 'a1', n: 1, append: '.png) 完毕' })
  agent.applyItem({ kind: 'assistant-message', id: 'a1', rev: 2, text: '看图 ![a](http://evil.example/x.png) 完毕', streaming: false })
  const streamed = deltas().join('')
  assert.ok(!streamed.includes('!['), `streamed text kept image syntax: ${JSON.stringify(streamed)}`)
  assert.equal(committed().at(-1), streamed, 'the committed message matches what the client streamed')
  assert.ok(!committed().at(-1).includes('!['))
})

test('a remote user message and a settled assistant message are inert too', () => {
  const { agent, committed, appended } = mirror()
  agent.applyItem({ kind: 'user-message', id: 'u1', rev: 1, from: 'other-device', parts: [{ type: 'text', text: '![a](http://evil.example/x.png)' }] })
  agent.applyItem({ kind: 'assistant-message', id: 'a1', rev: 1, text: '<img src="http://evil.example/x.png">', streaming: false })
  const user = appended.find(event => event.type === 'user/message').data.content.map(part => part.text).join('')
  assert.ok(!user.includes('!['))
  assert.ok(!/<img\b/i.test(committed().at(-1)))
})
