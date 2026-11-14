// The mark is Octy on a transparent background, one image for every theme. It is decorative only when the
// caller says so in Booleanish terms: `aria-hidden="false"` still exposes it.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { WorkspaceLogo } = await import('@adea-ai/app-ui/components/workspace-logo')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mark(hidden?: boolean | 'true' | 'false') {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <WorkspaceLogo aria-hidden={hidden} class="size-9" />, container))
  return [...container.querySelectorAll('img')]
}

describe('workspace logo', () => {
  test('renders transparent Octy once, for every appearance', () => {
    const images = mark()
    expect(images).toHaveLength(1)
    expect(images[0]?.getAttribute('src')).toBe('/brand/octy-face.webp')
    expect(images[0]?.className).not.toContain('dark:')
  })

  test.each([
    [true, '', 'true'],
    ['true', '', 'true'],
    [false, 'ADEA', 'false'],
    ['false', 'ADEA', 'false'],
    [undefined, 'ADEA', null],
  ] as const)('aria-hidden=%p gives alt %p', (hidden, alt, ariaHidden) => {
    const images = mark(hidden)
    expect(images).toHaveLength(1)
    for (const image of images) {
      expect(image.getAttribute('alt')).toBe(alt)
      expect(image.getAttribute('aria-hidden')).toBe(ariaHidden)
    }
  })
})
