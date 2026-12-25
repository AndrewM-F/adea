// An app's settings page: a secret's buttons say what they save, and keep focus.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AppSettingsSection } = await import('../../src/settings-page')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const button = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!

test('saving and clearing a secret name the field and leave keyboard focus in it', async () => {
  const kept = new Map<string, string>()
  dispose = render(
    () => (
      <AppSettingsSection
        title="Notes"
        fields={[{ key: 'token', type: 'secret', label: 'API token' }]}
        values={() => ({})}
        onChange={() => {}}
        secrets={{
          keys: async () => [...kept.keys()],
          set: async (key, value) => void kept.set(key, value),
          delete: async (key) => void kept.delete(key),
        }}
      />
    ),
    document.body
  )
  await settle()
  const input = document.querySelector<HTMLInputElement>('input')!
  input.value = 'abc'
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  button('Save API token').focus()
  button('Save API token').click()
  await settle()
  expect(kept.get('token')).toBe('abc')
  expect(document.activeElement).toBe(input)
  button('Clear API token').focus()
  button('Clear API token').click()
  await settle()
  expect(kept.size).toBe(0)
  expect(document.activeElement).toBe(input)
})
