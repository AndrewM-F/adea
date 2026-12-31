import { describe, expect, spyOn, test } from 'bun:test'

import { parseInline, parseMarkdown, stripComments } from '../src/source-control-app/model/markdown'

type OperationCounts = {
  sliceCalls: number
  sliceChars: number
  trimCalls: number
  splitCalls: number
  replaceCalls: number
  regexCalls: number
}

/** Counts string/regex entry points at the reader's call sites, not the engine calls inside them. */
function measureOperations<T>(run: () => T): { result: T; operations: OperationCounts } {
  const operations: OperationCounts = {
    sliceCalls: 0,
    sliceChars: 0,
    trimCalls: 0,
    splitCalls: 0,
    replaceCalls: 0,
    regexCalls: 0,
  }
  const originalSlice = String.prototype.slice
  const originalTrim = String.prototype.trim
  const originalSplit = String.prototype.split
  const originalReplace = String.prototype.replace
  const originalExec = RegExp.prototype.exec
  const originalTest = RegExp.prototype.test
  const originalMatch = String.prototype.match
  let regexDepth = 0
  const spies = [
    spyOn(String.prototype, 'slice').mockImplementation(function (
      this: string,
      start?: number,
      end?: number
    ) {
      operations.sliceCalls += 1
      const result = originalSlice.call(this, start, end)
      operations.sliceChars += result.length
      return result
    }),
    spyOn(String.prototype, 'trim').mockImplementation(function (this: string) {
      operations.trimCalls += 1
      return originalTrim.call(this)
    }),
    spyOn(String.prototype, 'split').mockImplementation(function (
      this: string,
      separator?: string | RegExp,
      limit?: number
    ) {
      operations.splitCalls += 1
      return limit === undefined
        ? originalSplit.call(this, separator)
        : originalSplit.call(this, separator, limit)
    }),
    spyOn(String.prototype, 'replace').mockImplementation(function (
      this: string,
      search: string | RegExp,
      replacement: string | ((substring: string, ...args: string[]) => string)
    ) {
      operations.replaceCalls += 1
      if (typeof search !== 'string') {
        if (regexDepth === 0) operations.regexCalls += 1
        regexDepth += 1
        try {
          return originalReplace.call(this, search, replacement as string)
        } finally {
          regexDepth -= 1
        }
      }
      return originalReplace.call(this, search, replacement as string)
    }),
    spyOn(String.prototype, 'match').mockImplementation(function (
      this: string,
      pattern: string | RegExp
    ) {
      if (regexDepth === 0) operations.regexCalls += 1
      regexDepth += 1
      try {
        return originalMatch.call(this, pattern)
      } finally {
        regexDepth -= 1
      }
    }),
    spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, value: string) {
      if (regexDepth === 0) operations.regexCalls += 1
      return originalExec.call(this, value)
    }),
    spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, value: string) {
      if (regexDepth === 0) operations.regexCalls += 1
      regexDepth += 1
      try {
        return originalTest.call(this, value)
      } finally {
        regexDepth -= 1
      }
    }),
  ]
  try {
    return { result: run(), operations }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

function countArrayEntryVisits<T>(run: () => T): { result: T; visits: number } {
  let visits = 0
  const original = Array.prototype[Symbol.iterator]
  const spy = spyOn(Array.prototype, Symbol.iterator).mockImplementation(function (
    this: unknown[]
  ) {
    const iterator = original.call(this)
    return {
      next() {
        const step = iterator.next()
        if (!step.done) visits += 1
        return step
      },
      [Symbol.iterator]() {
        return this
      },
    }
  })
  try {
    return { result: run(), visits }
  } finally {
    spy.mockRestore()
  }
}

describe('markdown reader correctness and safety', () => {
  test('provider HTML and URL schemes stay plain tree text, never markup', () => {
    const blocks = parseMarkdown(
      [
        '<!-- template -->',
        '<script>alert(1)</script>',
        '',
        '<img src=x onerror=alert(1)>',
        '',
        '[click](javascript:alert(1)) and ![alt](data:image/svg+xml,<svg>)',
      ].join('\n')
    )
    expect(blocks.map((block) => block.kind)).toEqual(['paragraph', 'paragraph', 'paragraph'])
    expect(blocks[0]).toEqual({
      kind: 'paragraph',
      inlines: [{ kind: 'text', text: '<script>alert(1)</script>' }],
    })
    expect(blocks[1]).toEqual({
      kind: 'paragraph',
      inlines: [{ kind: 'text', text: '<img src=x onerror=alert(1)>' }],
    })
    expect(blocks[2]).toEqual({
      kind: 'paragraph',
      inlines: [
        {
          kind: 'link',
          href: 'javascript:alert(1',
          children: [{ kind: 'text', text: 'click' }],
        },
        { kind: 'text', text: ') and ' },
        { kind: 'text', text: '[image: alt]' },
      ],
    })
  })

  test('comments cannot reassemble around removals or leave an unterminated tail', () => {
    expect(stripComments('a<!<!---->--b')).toBe('a')
    expect(stripComments('<!<!--- x -->-- y -->z')).toBe('z')
    expect(stripComments('safe<!-- never closes')).toBe('safe')
    expect(stripComments('a < ! -- b')).toBe('a < ! -- b')
    const prefix = 'x'.repeat(4_000)
    expect(stripComments(`${prefix}<!--${'y'.repeat(4_000)}`)).toBe(prefix)
    expect(stripComments('<!<!---->--'.repeat(2_000))).toBe('')
  })

  test('inline spans stop at the 2,000-character boundary with the legacy edge behavior', () => {
    const emBody = 'a'.repeat(1_998)
    expect(parseInline(`*${emBody}*x`)).toEqual([
      { kind: 'em', children: [{ kind: 'text', text: emBody }] },
      { kind: 'text', text: 'x' },
    ])
    const emOver = `*${'a'.repeat(1_999)}*`
    expect(parseInline(emOver)).toEqual([{ kind: 'text', text: emOver }])

    const strongBody = 'a'.repeat(1_996)
    expect(parseInline(`**${strongBody}**`)).toEqual([
      { kind: 'strong', children: [{ kind: 'text', text: strongBody }] },
    ])

    const linkHref = 'a'.repeat(1_995)
    expect(parseInline(`[x](${linkHref})y`)).toEqual([
      { kind: 'link', children: [{ kind: 'text', text: 'x' }], href: linkHref },
      { kind: 'text', text: 'y' },
    ])
    const linkOver = `[x](${'a'.repeat(1_996)})`
    expect(parseInline(linkOver)).toEqual([{ kind: 'text', text: linkOver }])

    expect(parseInline('![](x)')).toEqual([{ kind: 'text', text: '[image]' }])
    expect(parseInline('[](x)')).toEqual([{ kind: 'link', children: [], href: 'x' }])
    expect(parseInline('use snake_case_name here')).toEqual([
      { kind: 'text', text: 'use snake_case_name here' },
    ])
  })
})

describe('markdown reader operation bounds', () => {
  test('adversarial inline openers allocate one bounded text slice, not one per marker', () => {
    for (const source of ['*a '.repeat(10_000), '![ '.repeat(10_000)]) {
      const { result, operations } = measureOperations(() => parseInline(source))
      expect(result).toEqual([{ kind: 'text', text: source }])
      expect(operations.sliceCalls).toBeLessThanOrEqual(8)
      expect(operations.sliceChars).toBeLessThanOrEqual(source.length * 2)
      expect(operations.trimCalls).toBe(0)
      expect(operations.regexCalls).toBeLessThanOrEqual(source.length * 2)
    }
  })

  test('malformed many-line markdown reads linearly without per-marker window copies', () => {
    const lines = 20_000
    const source = '*\n'.repeat(lines)
    const { result, operations } = measureOperations(() => parseMarkdown(source))
    expect(result).toEqual([
      { kind: 'paragraph', inlines: [{ kind: 'text', text: source.slice(0, -1) }] },
    ])
    expect(operations.sliceCalls).toBeLessThanOrEqual(8)
    expect(operations.sliceChars).toBeLessThanOrEqual(source.length * 2)
    expect(operations.trimCalls).toBeLessThanOrEqual(lines)
    expect(operations.regexCalls).toBeLessThanOrEqual(source.length * 2)
    expect(operations.splitCalls).toBeLessThanOrEqual(2)
  })

  test('comment removal stays bounded for large finite, nested and unterminated comments', () => {
    const comments = '<!-- note -->'.repeat(2_000)
    const finite = measureOperations(() => stripComments(comments))
    expect(finite.result).toBe('')
    expect(finite.operations.replaceCalls).toBeLessThanOrEqual(1)
    expect(finite.operations.sliceCalls).toBeLessThanOrEqual(1)

    const nested = '<!<!---->--'.repeat(2_000)
    const reassembly = measureOperations(() => stripComments(nested))
    expect(reassembly.result).toBe('')
    expect(reassembly.operations.replaceCalls).toBeLessThanOrEqual(2)
    expect(reassembly.operations.sliceCalls).toBeLessThanOrEqual(8)
    expect(reassembly.operations.sliceChars).toBeLessThanOrEqual(nested.length * 2)
    expect(reassembly.operations.regexCalls).toBeLessThanOrEqual(2)

    const prefix = 'a'.repeat(5_000)
    const open = `${prefix}<!--${'b'.repeat(5_000)}`
    const unterminated = measureOperations(() => stripComments(open))
    expect(unterminated.result).toBe(prefix)
    expect(unterminated.operations.replaceCalls).toBe(0)
    expect(unterminated.operations.sliceCalls).toBeLessThanOrEqual(2)
    expect(unterminated.operations.sliceChars).toBeLessThanOrEqual(open.length)
    expect(unterminated.operations.regexCalls).toBe(0)
  })

  test('long list continuations append in place instead of copying the growing inline array', () => {
    const continuations = 1_000
    const source = '- item\n' + '  **a** x\n'.repeat(continuations)
    const { result, visits } = countArrayEntryVisits(() => parseMarkdown(source))
    expect(visits).toBe(2_001)
    expect(visits).toBeLessThanOrEqual(4_016)
    expect(result).toHaveLength(1)
    const block = result[0]!
    if (block.kind !== 'list') throw new Error('expected a list')
    expect(block.items).toHaveLength(1)
    expect(block.items[0]!.inlines).toHaveLength(continuations * 3 + 1)
    expect(block.items[0]!.inlines[0]).toEqual({ kind: 'text', text: 'item' })
    expect(block.items[0]!.inlines.at(-1)).toEqual({ kind: 'text', text: ' x' })
  })

  test('plain prose skips newline normalization and comment regexes, and mixed docs stay bounded', () => {
    const plain = 'ordinary prose line without markup\n'.repeat(2_000)
    const prose = measureOperations(() => parseMarkdown(plain))
    expect(prose.result).toHaveLength(1)
    expect(prose.operations.replaceCalls).toBe(0)
    expect(prose.operations.trimCalls).toBe(0)
    expect(prose.operations.sliceChars).toBeLessThanOrEqual(plain.length * 2)
    expect(prose.operations.regexCalls).toBeLessThanOrEqual(4)

    const parts = Array.from(
      { length: 120 },
      (_, i) =>
        `## Head ${i}\n\nPara **bold ${i}** and [link ${i}](https://example.com/${i}) and \`code ${i}\`.\n\n- [x] item ${i} with ~~strike~~\n- [ ] second\n\n\`\`\`ts\nconst x${i} = ${i}\n\`\`\``
    )
    const mixed = parts.join('\n\n')
    const lineCount = mixed.split('\n').length
    const document = measureOperations(() => parseMarkdown(mixed))
    expect(document.result).toHaveLength(parts.length * 4)
    expect(document.result[0]).toMatchObject({ kind: 'heading', level: 2 })
    expect(document.result[1]).toMatchObject({ kind: 'paragraph' })
    expect(document.result[3]).toEqual({ kind: 'code', text: 'const x0 = 0' })
    expect(document.operations.sliceChars).toBeLessThanOrEqual(mixed.length * 2)
    expect(document.operations.trimCalls).toBeLessThanOrEqual(lineCount)
    expect(document.operations.replaceCalls).toBeLessThanOrEqual(2)
  })
})
