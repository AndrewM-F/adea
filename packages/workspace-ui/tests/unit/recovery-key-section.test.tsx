// The recovery key as a person makes it: its code is on screen once, so a copy that did not happen
// has to say so. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { RecoveryKeySection } = await import('../../src/recovery-key-section')

const CODE = 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH'
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the section never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('a recovery key that could not be copied says so', async () => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => Promise.reject(new Error('NotAllowedError')) },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <RecoveryKeySection
          workspaceId="workspace"
          status={async () => ({ present: false, canCreate: true })}
          create={async () => ({ code: CODE })}
        />
      ),
      container
    )
  )
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  await waitFor(() => button('Create') !== undefined, 'Create')
  button('Create')!.click()
  await waitFor(() => container.textContent!.includes(CODE), 'the code')
  button('Copy')!.click()
  await waitFor(() => recordedTitles().length > 0, 'a toast')
  expect(recordedTitles()).toEqual(['Couldn’t copy the key. Select it and copy it.'])
  expect(button('Copied')).toBeUndefined()
  expect(container.textContent).toContain(CODE)
})
