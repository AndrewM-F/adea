import { expect, test } from 'bun:test'
import { decodeDraft } from '../src/source-control-app/model/persistence'

test('a broken range start keeps the review text at its valid end line', () => {
  const comment = { id: 'c', path: 'src/例.ts', line: 4, side: 'right', body: 'keep this' }
  for (const startLine of [-1, 0, 1, 3, 4, 5, 2.5]) {
    const comments = decodeDraft({
      headSha: 'a'.repeat(40),
      body: '',
      comments: [{ ...comment, startLine }],
    })?.comments
    expect(comments).toEqual([
      startLine === 1 || startLine === 3 ? { ...comment, startLine } : comment,
    ])
  }
})
