// Settings › Home backup: its buttons rest without dropping the keyboard focus they were pressed with.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { HomeBackupSettings } = await import('../../src/home-backup-settings')
type Service = Parameters<typeof HomeBackupSettings>[0]['service']

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name
  )!

test('Download backup keeps keyboard focus, and waits for a long enough passphrase', async () => {
  const exported: string[] = []
  const service = {
    history: async () => ({ ok: false, code: 'unavailable' }),
    export: async (_: string, secret: string) => {
      exported.push(secret)
      return { ok: false, code: 'unavailable' }
    },
  } as unknown as Service
  dispose = render(() => <HomeBackupSettings workspaceId="w1" service={service} />, document.body)
  await settle()
  const download = button('Download backup')
  download.focus()
  download.click()
  await settle()
  expect(exported).toEqual([])
  const passphrase = document.querySelector<HTMLInputElement>('input[type="password"]')!
  passphrase.value = 'correct horse battery'
  passphrase.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  expect(download.getAttribute('aria-disabled')).toBeNull()
  download.click()
  await settle()
  expect(exported).toEqual(['correct horse battery'])
  // A native `disabled` would drop the focus; the browser does so, the test DOM does not.
  expect(download.disabled).toBe(false)
  expect(download.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(download)
  // Why the buttons rest is said beside the field.
  expect(document.querySelector('button[aria-label="About Backup passphrase"]')).not.toBeNull()
})
