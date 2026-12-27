import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { RichText } = await import('../src/source-control-app/components/rich-text')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

test('a review body replaces nested markup, long lists and empty text in place', async () => {
  const [body, setBody] = createSignal(
    '##### 東京 🦊\n\n> **bold _inner_** [label](#note) ~~gone~~\n\n<em>literal</em><!-- hidden -->'
  )
  const root = document.createElement('div')
  const dispose = render(() => <RichText text={body()} />, root)
  try {
    expect(root.querySelector('[role="heading"][aria-level="6"]')?.textContent).toBe('東京 🦊')
    expect(root.querySelector('blockquote strong em')?.textContent).toBe('inner')
    expect(root.querySelector('span.dev-scm-md__link[title="#note"]')?.textContent).toBe('label')
    expect(root.querySelector('s')?.textContent).toBe('gone')
    expect(root.querySelector('a')).toBeNull()
    expect(root.lastElementChild?.lastElementChild?.textContent).toBe('<em>literal</em>')
    setBody('- [x] é\n- [ ] `code`\n'.repeat(100))
    await until(() => root.querySelectorAll('ul li').length === 200, 'task list')
    expect(root.querySelector('blockquote')).toBeNull()
    expect(root.querySelector('li')?.textContent).toBe('☑ é')
    expect(root.querySelector('li:last-child')?.textContent).toBe('☐ code')
    expect(root.querySelectorAll('li code')).toHaveLength(100)
    setBody('1. item\n\n~~~\n<sample>\n~~~\n\n| col |\n| --- |')
    await until(() => root.querySelectorAll('pre').length === 2, 'code and table')
    expect(root.querySelector('ol li')?.textContent).toBe('item')
    expect(root.querySelector('pre')?.textContent).toBe('<sample>')
    setBody('')
    await until(() => root.textContent === '', 'empty review')
    expect(root.querySelector('.dev-scm-md')?.childElementCount).toBe(0)
  } finally {
    dispose()
  }
})
