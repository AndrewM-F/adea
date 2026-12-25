/*
 * "Send to chat": what an agent is given for a picked element, a screenshot or annotations, and
 * that no credential reaches it.
 */
import { describe, expect, test } from 'bun:test'
import type {
  BrowserAnnotation,
  BrowserCapture,
  BrowserCapturedElement,
} from '@adea-ai/types/dev-runtime'

import {
  annotationContextMarkdown,
  annotationMarks,
  base64Bytes,
  captureExtension,
  capturedElementOf,
  chatFileName,
  elementContextMarkdown,
  elementTerminalText,
  groupAnnotationShots,
  looksSecret,
  safePageUrl,
  sanitizeElementHtml,
} from '../src/browser/send-to-chat-model'

const element = (overrides: Partial<BrowserCapturedElement> = {}): BrowserCapturedElement => ({
  selector: '[data-testid="save"]',
  tag: 'button',
  role: 'button',
  name: 'Save',
  html: '<button data-testid="save" onclick="steal()">Save</button>',
  text: 'Save',
  box: { x: 10.04, y: 20, width: 80, height: 32 },
  styles: { color: 'rgb(0, 0, 0)', display: 'inline-flex', 'box-shadow': 'none' },
  ...overrides,
})

const capture = (page: Partial<BrowserCapture['page']> = {}): BrowserCapture =>
  ({
    mode: 'viewport',
    page: {
      url: 'https://example.test/app',
      title: 'App',
      width: 1000,
      height: 500,
      scrollX: 0,
      scrollY: 0,
      deviceScaleFactor: 2,
      ...page,
    },
  }) as unknown as BrowserCapture

const annotation = (overrides: Partial<BrowserAnnotation> = {}): BrowserAnnotation => ({
  targetId: 't',
  kind: 'point',
  x: 0.5,
  y: 0.5,
  id: 'a',
  screenshotId: 's',
  createdAt: '2026-11-25T00:00:00.000Z',
  ...overrides,
})

describe('looksSecret', () => {
  test('names that carry credentials, split by case and punctuation', () => {
    for (const name of ['access_token', 'X-Amz-Signature', 'apiKey', 'sessionid', 'csrf-token'])
      expect(looksSecret(name)).toBe(true)
    for (const name of ['page', 'q', 'tokenizer', 'sort']) expect(looksSecret(name)).toBe(false)
  })

  test('in markup, words that mostly name ordinary data are kept', () => {
    expect(looksSecret('code')).toBe(true)
    expect(looksSecret('data-code', 'attribute')).toBe(false)
    expect(looksSecret('data-key', 'attribute')).toBe(false)
    expect(looksSecret('data-auth-token', 'attribute')).toBe(true)
  })
})

describe('safePageUrl', () => {
  test('drops user info and redacts credential query values', () => {
    expect(safePageUrl('https://me:pw@example.test/p?q=1&access_token=abc&code=xyz')).toBe(
      'https://example.test/p?q=1&access_token=redacted&code=redacted'
    )
  })

  test('a fragment carrying parameters is dropped, a plain anchor kept', () => {
    expect(safePageUrl('https://example.test/cb#access_token=abc&state=1')).toBe(
      'https://example.test/cb'
    )
    expect(safePageUrl('https://example.test/doc#intro')).toBe('https://example.test/doc#intro')
  })

  test('something that is not a URL comes back bounded', () => {
    expect(safePageUrl('not a url')).toBe('not a url')
    expect(safePageUrl('x'.repeat(5000))).toHaveLength(2048)
  })
})

describe('sanitizeElementHtml', () => {
  test('empties scripts and drops event handlers', () => {
    expect(
      sanitizeElementHtml('<div onclick="x()"><script>fetch("/")</script><b>hi</b></div>')
    ).toBe('<div><script></script><b>hi</b></div>')
  })

  test('redacts secret attributes, form values and credential query values', () => {
    const html = sanitizeElementHtml(
      '<form action="/login?token=abc&next=/"><input name="password" value="hunter2">' +
        '<meta name="csrf" content="x" data-csrf-token="t"><img src="https://cdn.test/a.png?sig=1&w=2"></form>'
    )
    expect(html).not.toContain('hunter2')
    expect(html).not.toContain('data-csrf-token="t"')
    expect(html).toContain('action="/login?token=redacted&next=/"')
    expect(html).toContain('value="redacted"')
    expect(html).toContain('data-csrf-token="redacted"')
    expect(html).toContain('src="https://cdn.test/a.png?sig=redacted&w=2"')
  })

  test('redacts a value that holds angle brackets, and leaves out an unfinished last tag', () => {
    expect(
      sanitizeElementHtml('<p title="a<b" data-auth-token="one>two" onclick="x()">hi</p>')
    ).toBe('<p title="a<b" data-auth-token="redacted">hi</p>')
    expect(sanitizeElementHtml('<b>hi</b><input type="text" value="hunt')).toBe('<b>hi</b>')
    expect(sanitizeElementHtml('<b>hi</b><script>let a = 1')).toBe('<b>hi</b><script></script>')
    expect(sanitizeElementHtml('<b>1 < 2</b>')).toBe('<b>1 < 2</b>')
    // Any name a page gives an element, and nothing from a comment.
    expect(sanitizeElementHtml('<my_field data-auth-token="tok">a<br/></my_field>')).toBe(
      '<my_field data-auth-token="redacted">a<br/></my_field>'
    )
    expect(sanitizeElementHtml(`<b>it</b><!-- don't <i --><i>stays</i>`)).toBe(
      '<b>it</b><i>stays</i>'
    )
  })

  test('shortens long inline data and long values', () => {
    const data = `data:image/png;base64,${'A'.repeat(400)}`
    const html = sanitizeElementHtml(`<img src="${data}" title="${'t'.repeat(600)}">`)
    expect(html).toContain('src="data:image/png;base64,[422 characters]"')
    expect(html).toContain(`title="${'t'.repeat(512)}…"`)
  })

  test('cuts on a tag boundary and says so', () => {
    const html = sanitizeElementHtml(`<ul>${'<li>item</li>'.repeat(100)}</ul>`, 200)
    expect(html.length).toBeLessThan(260)
    expect(html).toMatch(/<\/li>\n<!-- cut at 200 of \d+ characters -->$/)
  })

  test('quotes in kept values stay escaped', () => {
    expect(sanitizeElementHtml(`<a title='say "hi"'>x</a>`)).toBe(`<a title='say "hi"'>x</a>`)
  })
})

describe('chatFileName', () => {
  test('a name the attachment store takes', () => {
    expect(chatFileName('https://example.test:3000/a', 'button save', '.md')).toBe(
      'example.test-3000 button save.md'
    )
    const traversal = chatFileName(undefined, '../../etc', '.png')
    expect(traversal).toMatch(/^page [A-Za-z0-9._ -]+\.png$/)
    expect(traversal).not.toContain('..')
    expect(traversal).not.toContain('/')
    expect(chatFileName('nope', '', '.jpg')).toBe('page.jpg')
  })
})

describe('element context', () => {
  test('the context file names the element and leaves no credential', () => {
    const markdown = elementContextMarkdown({
      url: 'https://example.test/app?token=abc',
      title: 'App',
      element: element(),
      image: { name: 'example.test button.png', width: 160, height: 64 },
    })
    expect(markdown).toContain('# Element on https://example.test/app?token=redacted')
    expect(markdown).toContain('Selector: `[data-testid="save"]`')
    expect(markdown).toContain('Role: button')
    expect(markdown).toContain('Accessible name: Save')
    expect(markdown).toContain('Box (CSS px, viewport): x 10, y 20, 80 x 32')
    expect(markdown).toContain('Image: example.test button.png (160 x 64 px)')
    expect(markdown).toContain('- display: inline-flex')
    expect(markdown).not.toContain('box-shadow')
    expect(markdown).not.toContain('steal()')
    expect(markdown).not.toContain('abc')
  })

  test('a fence is longer than any backtick run in the content', () => {
    const markdown = elementContextMarkdown({
      url: 'https://example.test',
      element: element({ text: 'a ```` b' }),
    })
    expect(markdown).toContain('`````text\na ```` b\n`````')
  })

  test('the terminal gets one line and the markup', () => {
    expect(elementTerminalText('https://example.test/?sid=1', element())).toBe(
      'https://example.test/?sid=redacted element `[data-testid="save"]`\n<button data-testid="save">Save</button>'
    )
  })

  test('without a capture the picker reading stands in', () => {
    const picked = capturedElementOf(
      {
        element: { tag: 'a', classes: [], selector: 'a', html: '<a></a>', text: '' },
        role: 'link',
      } as never,
      undefined
    )
    expect(picked).toEqual({
      selector: 'a',
      tag: 'a',
      role: 'link',
      html: '<a></a>',
      text: '',
      box: { x: 0, y: 0, width: 0, height: 0 },
      styles: {},
    })
    expect(capturedElementOf(undefined, { element: element() })).toEqual(element())
    expect(capturedElementOf(undefined, undefined)).toBeUndefined()
  })
})

describe('annotations', () => {
  test('annotations of one view share an image, numbered in the order made', () => {
    const first = capture()
    const scrolled = capture({ scrollY: 400 })
    const groups = groupAnnotationShots([
      { annotation: annotation({ id: '1' }), capture: first },
      { annotation: annotation({ id: '2' }), capture: scrolled },
      { annotation: annotation({ id: '3' }), capture: capture() },
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]!.capture).toBe(first)
    expect(groups[0]!.marks.map((mark) => [mark.number, mark.annotation.id])).toEqual([
      [1, '1'],
      [3, '3'],
    ])
    expect(groups[1]!.marks.map((mark) => mark.number)).toEqual([2])
  })

  test('marks are placed at the image size', () => {
    const [group] = groupAnnotationShots([
      {
        annotation: annotation({ kind: 'rect', x: 0.1, y: 0.2, width: 0.5, height: 0.25 }),
        capture: capture(),
      },
      { annotation: annotation({ x: 0.5, y: 0.5 }), capture: capture() },
    ])
    expect(annotationMarks(group!, 2000, 1000)).toEqual([
      { number: 1, kind: 'rect', x: 200, y: 200, width: 1000, height: 250 },
      { number: 2, kind: 'point', x: 1000, y: 500 },
    ])
  })

  test('the notes file gives each mark its place in CSS px and its note', () => {
    const groups = groupAnnotationShots([
      {
        annotation: annotation({
          kind: 'rect',
          x: 0.1,
          y: 0.2,
          width: 0.5,
          height: 0.25,
          text: 'too\nwide',
        }),
        capture: capture({ url: 'https://example.test/?token=x' }),
      },
      {
        annotation: annotation({ x: 0.5, y: 0.5 }),
        capture: capture({ url: 'https://example.test/?token=x' }),
      },
    ])
    expect(annotationContextMarkdown(groups, ['shot.jpg'])).toBe(
      [
        '# Annotations',
        '',
        '## shot.jpg',
        '',
        'Page: https://example.test/?token=redacted',
        'Viewport: 1000 x 500 CSS px, scrolled to 0, 0',
        '',
        '1. region at x 100, y 100, 500 x 125 CSS px: too wide',
        '2. point at x 500, y 250 CSS px',
        '',
      ].join('\n')
    )
  })
})

describe('bytes and names', () => {
  test('base64 decodes to bytes and the extension follows the type', () => {
    expect(Array.from(base64Bytes(btoa('\u0000ÿ')))).toEqual([0, 255])
    expect(captureExtension('image/png')).toBe('.png')
    expect(captureExtension('image/webp')).toBe('.webp')
    expect(captureExtension('image/jpeg')).toBe('.jpg')
  })
})
