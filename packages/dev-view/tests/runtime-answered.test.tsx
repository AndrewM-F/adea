// Usage and Source control opened at launch, before the desktop has said whose data this is, and
// on a computer whose runtime never starts. The DOM is registered before the components load
// because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { createUnavailableDevRuntimeService, type DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { UsageApp } = await import('../src/usage-app/app')
const { SourceControlApp } = await import('../src/source-control-app/app')
const { until } = await import('./until')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const views = {
  Usage: (runtime: DevRuntimeService) => <UsageApp runtime={runtime} />,
  'Source control': (runtime: DevRuntimeService) => <SourceControlApp runtime={runtime} />,
}

function open(view: keyof typeof views, runtime: DevRuntimeService) {
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(render(() => views[view](runtime), root))
  return {
    text: () => root.textContent ?? '',
    loading: () => root.querySelector('[role="progressbar"]') !== null,
  }
}

describe.each(['Usage', 'Source control'] as const)('%s with no runtime yet', (view) => {
  test('a desktop still binding shows the loading bar, then why nothing came', async () => {
    const first = Promise.withResolvers<void>()
    const shown = open(view, { ...createUnavailableDevRuntimeService(), ready: first.promise })
    expect(shown.loading()).toBe(true)
    expect(shown.text()).not.toContain('Desktop')
    first.resolve()
    await until(() => shown.text().includes('This computer’s runtime isn’t running'), 'the reason')
    expect(shown.text()).toContain(`${view} isn’t available`)
    expect(shown.loading()).toBe(false)
  })

  test('the web app, which has none, points to the desktop', async () => {
    const shown = open(view, createUnavailableDevRuntimeService())
    await until(() => shown.text().includes('Desktop'), 'the way there')
    expect(shown.loading()).toBe(false)
  })
})
