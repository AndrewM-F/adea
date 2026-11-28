// The notice desktop sign-in shows when the system browser did not open. The DOM is registered
// before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DesktopSignInLinkNotice } = await import('../src/components/desktop-sign-in-link-notice')

const LINK = 'https://adea.example/api/auth/desktop/authorize?state=s'
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function mount(writeClipboard: (text: string) => Promise<void>) {
  const dismissed = { count: 0 }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <DesktopSignInLinkNotice
        link={LINK}
        onDismiss={() => (dismissed.count += 1)}
        writeClipboard={writeClipboard}
      />
    ),
    host
  )
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === label)
  return { host, button, dismissed }
}

test('shows the sign-in link and copies it', async () => {
  const copied: string[] = []
  const notice = mount(async (text) => void copied.push(text))
  expect(notice.host.textContent).toContain('Couldn’t open your browser')
  expect(notice.host.querySelector<HTMLInputElement>('input')?.value).toBe(LINK)
  notice.button('Copy link')!.click()
  await settle()
  expect(copied).toEqual([LINK])
  expect(notice.button('Copied')).toBeDefined()
})

test('a refused copy says to copy by hand; Dismiss closes it', async () => {
  const notice = mount(async () => {
    throw new Error('denied')
  })
  notice.button('Copy link')!.click()
  await settle()
  expect(notice.host.textContent).toContain('Couldn’t copy. Select the link and copy it.')
  notice.button('Dismiss')!.click()
  expect(notice.dismissed.count).toBe(1)
})
