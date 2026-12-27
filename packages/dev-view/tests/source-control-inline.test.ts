import { expect, test } from 'bun:test'

import { parseInline } from '../src/source-control-app/model/markdown'

test('all inline openers survive a long literal prefix and nested parsing', () => {
  const prefix = '📚α '.repeat(800)
  const source = prefix + '[**bold**](doc)![alt](img)~~gone~~` x `_here_ *now* tail'
  expect(parseInline(source)).toStrictEqual([
    { kind: 'text', text: prefix },
    {
      kind: 'link',
      href: 'doc',
      children: [{ kind: 'strong', children: [{ kind: 'text', text: 'bold' }] }],
    },
    { kind: 'text', text: '[image: alt]' },
    { kind: 'strike', children: [{ kind: 'text', text: 'gone' }] },
    { kind: 'code', text: 'x' },
    { kind: 'em', children: [{ kind: 'text', text: 'here' }] },
    { kind: 'text', text: ' ' },
    { kind: 'em', children: [{ kind: 'text', text: 'now' }] },
    { kind: 'text', text: ' tail' },
  ])
})

test('unmatched punctuation and ordinary runs stay in one text node', () => {
  const prefix = '👋 x_y_z! [unfinished ~ * \n \u2028 `` open '
  expect(parseInline(prefix + '`a` end')).toStrictEqual([
    { kind: 'text', text: prefix },
    { kind: 'code', text: 'a' },
    { kind: 'text', text: ' end' },
  ])
})

test('code is still parsed at the nesting limit while other markup stays literal', () => {
  const text = 'a **b** [x](y) ~~z~~ '
  expect(parseInline(text + '`c`', 4)).toStrictEqual([
    { kind: 'text', text },
    { kind: 'code', text: 'c' },
  ])
})
