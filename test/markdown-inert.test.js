import assert from 'node:assert/strict'
import test from 'node:test'
import { createInertStream, inertImages } from '../lib/markdown-inert.js'

function verifySplits(source, expected) {
  assert.equal(inertImages(source), expected)
  const check = chunks => {
    const stream = createInertStream()
    let result = ''
    for (const chunk of chunks) {
      result += stream.push(chunk)
      assert.doesNotMatch(result, /!\[|<(?:img|svg|image|iframe|script|style)\b/i)
    }
    assert.equal(result + stream.flush(), expected, JSON.stringify(chunks))
    assert.equal(stream.flush(), '')
  }
  check(source.split(''))
  for (let i = 0; i <= source.length; i++) check([source.slice(0, i), '', source.slice(i)])
}

test('ordinary punctuation, comparisons, links and code survive every delta boundary', () => {
  for (const text of [
    '', 'if (!ready) return', 'if (a < b && i<items.length && i<imgSize) go()!',
    'list.map<Foo>(f); x!=y; <im', 'const x = `你好😀!`', 'if (!', 'a <',
    '[文档](https://example.com) 与 **粗体**', '<https://example.com>', '<imaging> <img_src> <input2>',
  ]) verifySplits(text, text)
})

test('image and HTML openers are inert at every split, even in fences and nested references', () => {
  for (const text of [
    '![a](https://example.org "title")', '![x][ref]\n\n[ref]: https://example.org', '![ref]',
    '```md\n![a ![b](x) c](y)\n```', '~~~\n![x][]\n~~~', '`![x](url)`', '\\![x](url)', '![unclosed',
  ]) verifySplits(text, text.replaceAll('![', '！['))
  verifySplits('<ImG src="x"><svg><image href="x"/></svg>', '&lt;ImG src="x">&lt;svg>&lt;image href="x"/></svg>')
  verifySplits('<iframe><style>body{background:url(x)}</style><script', '&lt;iframe>&lt;style>body{background:url(x)}</style>&lt;script')
  verifySplits('<img!<img<svg!', '&lt;img!&lt;img&lt;svg!')
})
