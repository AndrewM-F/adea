// The settings form the shell draws for an app: what a field takes, and what it does with input it
// can't keep. The DOM is registered before Solid loads because its browser build decides what it is
// when imported.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { AppSettingsSection } = await import('../../src/settings-page')
const { resolveSettings } = await import('../../src/settings')
type AppSettingField = import('../../src/settings').AppSettingField

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const FIELDS: readonly AppSettingField[] = [
  { key: 'size', type: 'number', label: 'Size', default: 5, min: 1, max: 10, step: 0.5 },
  {
    key: 'name',
    type: 'text',
    label: 'Name',
    default: '',
    placeholder: 'Your name',
    maxLength: 10,
  },
  { key: 'on', type: 'switch', label: 'Turned on', default: false },
]

const input = (label: string) =>
  document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!

/** The section over a store that keeps values the way the shell does. */
function mount(stored: Record<string, unknown>) {
  const [values, setValues] = createSignal(resolveSettings(FIELDS, stored))
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppSettingsSection
        title="App"
        fields={FIELDS}
        values={values}
        onChange={(key, value) => setValues(resolveSettings(FIELDS, { ...values(), [key]: value }))}
      />
    ),
    root
  )
  flush()
  const type = (label: string, value: string) => {
    input(label).value = value
    input(label).dispatchEvent(new Event('change', { bubbles: true }))
    flush()
  }
  return { values, type }
}

test('a number past its range is kept at the nearest end, not reset to the default', () => {
  const { values, type } = mount({ size: 7 })
  type('Size', '99')
  expect(values().size).toBe(10)
  expect(input('Size').value).toBe('10')
  // The same again changes no value, and the field still shows what is kept.
  type('Size', '99')
  expect(input('Size').value).toBe('10')
  type('Size', '0')
  expect(values().size).toBe(1)
})

test('an emptied number field keeps the value it had', () => {
  const { values, type } = mount({ size: 7 })
  type('Size', '')
  expect(values().size).toBe(7)
  expect(input('Size').value).toBe('7')
})

test("a field carries the app's limits and placeholder", () => {
  mount({})
  expect(input('Size').min).toBe('1')
  expect(input('Size').max).toBe('10')
  expect(input('Size').step).toBe('0.5')
  expect(input('Name').getAttribute('maxlength')).toBe('10')
  expect(input('Name').placeholder).toBe('Your name')
})

test("a secret this computer can't keep says so in words", async () => {
  const shown = spyOn(toast, 'error').mockImplementation(() => 1)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppSettingsSection
        title="App"
        fields={[{ key: 'token', type: 'secret', label: 'Token' }]}
        values={() => ({})}
        onChange={() => {}}
        secrets={{
          keys: async () => [],
          set: async () => {
            throw new Error('secret_store_unavailable')
          },
          delete: async () => {},
        }}
      />
    ),
    root
  )
  flush()
  input('Token').value = 'fake'
  input('Token').dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  document.querySelector<HTMLButtonElement>('button')!.click()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(shown.mock.calls[0]?.[0]).toBe("Not saved: this computer's password store isn't available")
  shown.mockRestore()
})

test('a switch is named by its field', () => {
  mount({})
  expect(document.querySelector('[role="switch"]')?.getAttribute('aria-label')).toBe('Turned on')
})
