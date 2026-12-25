// Sizes and later finds reach Junk & leftovers while the person is already picking items: the row
// under their keyboard must stay the same element, or the focus falls back to the page.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { JanitorTab } = await import('../src/resources/resources-janitor')
type JanitorItem = import('@adea-ai/types/dev-runtime').JanitorItem

const found = (id: string, bytes?: string) =>
  ({
    id,
    section: 'cache',
    label: id,
    pathLabel: `~/junk/${id}`,
    state: bytes ? 'measured' : 'unmeasured',
    disposal: 'trash',
    observedAt: '2026-10-06T09:20:00.000Z',
    ...(bytes ? { bytes } : {}),
  }) as unknown as JanitorItem

test('a size that arrives keeps the focus on the item being picked', () => {
  const [items, setItems] = createSignal([found('one'), found('two')])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <JanitorTab
        report={{ observationGeneration: 1, items: [] } as never}
        items={items()}
        run={(async () => undefined) as never}
        onMeasure={() => undefined}
        onRefresh={() => undefined}
        onDone={() => undefined}
        searchFolders={[]}
        canEditFolders
        onChangeFolders={() => undefined}
      />
    ),
    host
  )
  flush()
  const review = [...host.querySelectorAll('button')].find((button) =>
    button.textContent?.startsWith('Review everything found')
  )
  review!.click()
  flush()
  const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  box.focus()
  box.click()
  flush()
  setItems([found('one', '1048576'), found('two'), found('three')])
  flush()
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(3)
  expect(host.textContent).toContain('Frees about 1.0 MB')
  expect(document.activeElement === box).toBe(true)
  expect(box.checked).toBe(true)
  dispose()
  host.remove()
})
