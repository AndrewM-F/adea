// The body of the toast desktop sign-in shows when the system browser did not open. The DOM is
// registered before Solid loads because its browser build decides what it is when it is imported.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { toast } from '@adea-ai/ui/components/ui/toast'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DesktopSignInLinkNotice } = await import('../src/components/desktop-sign-in-link-notice')

const LINK = 'https://adea.example/api/auth/desktop/authorize?state=s'
let dispose: (() => void) | undefined
const toastTitles: string[] = []
const showToast = spyOn(toast, 'show').mockImplementation((options) => {
  toastTitles.push(options.title)
  return toastTitles.length
})
const dismissToast = spyOn(toast, 'dismiss').mockImplementation(() => undefined)
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  toastTitles.length = 0
})
afterAll(async () => {
  showToast.mockRestore()
  dismissToast.mockRestore()
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function mount(writeClipboard: (text: string) => Promise<void>) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => <DesktopSignInLinkNotice link={LINK} writeClipboard={writeClipboard} />,
    host
  )
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === label)
  return { host, button }
}

test('shows the sign-in link and copies it', async () => {
  const copied: string[] = []
  const notice = mount(async (text) => void copied.push(text))
  expect(notice.host.querySelector<HTMLInputElement>('input')?.value).toBe(LINK)
  notice.button('Copy link')!.click()
  await settle()
  expect(copied).toEqual([LINK])
  expect(notice.button('Copied')).toBeDefined()
})

test('a refused copy toasts to copy by hand and keeps the link selectable', async () => {
  const notice = mount(async () => {
    throw new Error('denied')
  })
  notice.button('Copy link')!.click()
  await settle()
  expect(toastTitles).toEqual(['Couldn’t copy. Select the link and copy it.'])
  expect(notice.host.querySelector<HTMLInputElement>('input')?.value).toBe(LINK)
  expect(notice.button('Copy link')).toBeDefined()
})
