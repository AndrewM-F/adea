import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cssUrls, main, unresolvedCssUrls } from './check-client-css-urls.mjs'

const roots: string[] = []

function client(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'adea-css-urls-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('client stylesheet url() check', () => {
  test('reads quoted and unquoted references', () => {
    expect(cssUrls(`a{src:url(./a.woff2) format('woff2'),url("b.png");b:url( '/c.svg' )}`)).toEqual(
      ['./a.woff2', 'b.png', '/c.svg']
    )
  })

  test('accepts emitted files, root-relative paths and non-file references', async () => {
    const root = client({
      'start-assets/index.css': [
        '@font-face{src:url(/start-assets/geist-x.woff2)}',
        '.a{background:url(./icon.svg?v=1#frag)}',
        '.b{background:url(data:image/png;base64,AAAA)}',
        '.c{mask:url(#clip)}',
        '.d{background:url(https://example.invalid/x.png)}',
      ].join('\n'),
      'start-assets/geist-x.woff2': 'font',
      'start-assets/icon.svg': '<svg/>',
    })
    expect(await unresolvedCssUrls(root)).toEqual([])
  })

  test('reports a reference the build did not emit', async () => {
    const root = client({
      'start-assets/index.css': '@font-face{src:url(./files/geist-latin-wght-normal.woff2)}',
    })
    expect(await unresolvedCssUrls(root)).toEqual([
      { stylesheet: 'start-assets/index.css', url: './files/geist-latin-wght-normal.woff2' },
    ])
  })

  test('rejects a reference that escapes the client root', async () => {
    const root = client({ 'index.css': '.a{background:url(../outside.png)}' })
    expect(await unresolvedCssUrls(root)).toHaveLength(1)
  })

  test('keeps a reference whose percent-encoding is malformed as written', async () => {
    const root = client({
      'index.css': '.a{background:url(./100%.png)}.b{background:url(./gone%zz.png)}',
      '100%.png': 'png',
    })
    expect(await unresolvedCssUrls(root)).toEqual([
      { stylesheet: 'index.css', url: './gone%zz.png' },
    ])
  })
})

function io() {
  const out: unknown[] = []
  const err: unknown[] = []
  return {
    out,
    err,
    log: (line: unknown) => out.push(line),
    error: (line: unknown) => err.push(line),
  }
}

describe('client stylesheet url() command', () => {
  test('refuses arguments other than --client PATH', async () => {
    for (const argv of [[], ['--client'], ['--other', 'x']]) {
      const sink = io()
      expect(await main(argv, sink)).toBe(1)
      expect(sink.err).toEqual(['usage: check-client-css-urls.mjs --client PATH'])
      expect(sink.out).toEqual([])
    }
  })

  test('lists every missing reference and exits non-zero', async () => {
    const root = client({ 'a/index.css': '.a{background:url(./x.png)}.b{background:url(/y.png)}' })
    const sink = io()
    expect(await main(['--client', root], sink)).toBe(1)
    expect(sink.err).toEqual([
      'Client stylesheets reference files the build did not emit:\n  a/index.css: ./x.png\n  a/index.css: /y.png',
    ])
  })

  test('reports resolved and exits zero when every reference exists', async () => {
    const root = client({ 'index.css': '.a{background:url(./x.png)}', 'x.png': 'png' })
    const sink = io()
    expect(await main(['--client', root], sink)).toBe(0)
    expect(sink.out).toEqual(['{"cssUrls":"resolved"}'])
    expect(sink.err).toEqual([])
  })

  test('fails when the client root cannot be read', async () => {
    const sink = io()
    expect(await main(['--client', '/nonexistent-adea-css-root'], sink)).toBe(1)
    expect(sink.err).toHaveLength(1)
  })
})
