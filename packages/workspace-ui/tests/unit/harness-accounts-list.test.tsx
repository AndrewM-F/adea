// Settings › Machines › Harnesses: several harnesses update at once. A running update holds only
// its own row; every other row's Update stays clickable.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { HarnessAccountRow } from '../../src/connections-model'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { HarnessAccountsList } = await import('../../src/harness-accounts-list')
const { createHarnessOrder } = await import('../../src/harness-order')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const row = (harnessId: string, displayName: string): HarnessAccountRow => ({
  harnessId,
  displayName,
  value: '',
  options: [],
  accountCredentials: [],
  version: '1.0.0',
  latestVersion: '1.1.0',
  outdated: true,
  update: { manager: 'npm', command: `npm install -g ${harnessId}@latest` },
})

const button = (harnessId: string) =>
  document.querySelector<HTMLButtonElement>(`[data-harness-update="${harnessId}"]`)!
/** The update button keeps focus while held, so it is disabled by `aria-disabled`. */
const held = (harnessId: string) => button(harnessId).getAttribute('aria-disabled') === 'true'

test('an update in flight disables only its own row', () => {
  const [updating, setUpdating] = createSignal<ReadonlySet<string>>(new Set())
  const asked: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <HarnessAccountsList
        rows={[row('codex', 'Codex'), row('gemini', 'Gemini CLI'), row('qwen', 'Qwen Code')]}
        busy={false}
        updating={updating()}
        order={createHarnessOrder()}
        onUpdate={(picked) => {
          asked.push(picked.harnessId)
          setUpdating((current) => new Set(current).add(picked.harnessId))
        }}
      />
    ),
    root
  )
  button('codex').click()
  flush()
  expect(held('codex')).toBe(true)
  expect(button('codex').getAttribute('aria-busy')).toBe('true')
  expect(held('gemini')).toBe(false)
  // A second harness starts while the first still runs.
  button('gemini').click()
  flush()
  expect(held('gemini')).toBe(true)
  expect(held('qwen')).toBe(false)
  // A held row does not start its update twice.
  button('codex').click()
  flush()
  expect(asked).toEqual(['codex', 'gemini'])
})

test('a change that holds the whole list still disables every row', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <HarnessAccountsList
        rows={[row('codex', 'Codex'), row('gemini', 'Gemini CLI')]}
        busy
        order={createHarnessOrder()}
        onUpdate={() => undefined}
      />
    ),
    root
  )
  expect(held('codex')).toBe(true)
  expect(held('gemini')).toBe(true)
})
