// The Settings row for the Dock icon, exercised as a user would. A pick only counts once it is
// persisted: a failed save keeps its error, never asks the shell to change the icon, and never
// reads as saved. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// Outcomes are toasts; record them instead of mounting a toaster.
const notices: { tone: string; title: string }[] = []
const note = (tone: string) => (title: string) => {
  notices.push({ tone, title })
}
mock.module('@adea-ai/app-ui/lib/notify', () => ({
  notifyError: note('error'),
  notifyWarning: note('warning'),
  notifyInfo: note('info'),
  notifySuccess: note('success'),
  dismissNotice: () => undefined,
  createNoticeToast: () => undefined,
}))

const { render } = await import('solid-js/web')
const { AppIconSetting } = await import('../../src/app-icon-picker')

type Variant = 'white' | 'violet' | 'black'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  notices.length = 0
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the row never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function mount(options: { save(variant: Variant): Promise<boolean>; applied?: boolean }) {
  const applies: Variant[] = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(
      () => (
        <AppIconSetting
          value="white"
          save={options.save}
          apply={async (variant) => {
            applies.push(variant)
            return options.applied ?? false
          }}
        />
      ),
      container
    )
  )
  const pick = (variant: Variant) => {
    const label = variant[0]!.toUpperCase() + variant.slice(1)
    const option = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    if (!option) throw new Error(`no ${variant} option`)
    option.click()
  }
  return { container, applies, pick }
}

describe('app icon setting', () => {
  test('a failed save keeps its error and puts the Dock back on the saved icon', async () => {
    const { applies, pick } = mount({ save: async () => false, applied: true })
    pick('violet')
    await waitFor(() => notices.length > 0, 'the save error')
    expect(notices).toEqual([{ tone: 'error', title: 'Could not save the app icon.' }])
    expect(applies).toEqual(['violet', 'white'])
  })

  test('a pick changes the Dock as it is clicked, without waiting for the save', async () => {
    const save = Promise.withResolvers<boolean>()
    const pending = mount({ save: () => save.promise, applied: true })
    pending.pick('black')
    expect(pending.applies).toEqual(['black'])
    save.resolve(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(notices).toEqual([])
  })

  test('says so when the shell cannot change the Dock icon', async () => {
    const kept = mount({ save: async () => true, applied: false })
    kept.pick('violet')
    await waitFor(() => notices.length > 0, 'the note')
    expect(notices).toEqual([{ tone: 'warning', title: 'Could not change the Dock icon.' }])
    expect(kept.applies).toEqual(['violet'])
  })
})
