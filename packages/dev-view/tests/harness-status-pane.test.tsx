// Installed harnesses share their button texts: each button's name starts with the text on it
// (voice control) and says the harness it acts on (a screen reader's list of buttons).
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { HarnessStatusPane } = await import('../src/agents/harness-status-pane')
type Row = import('../src/agents/harness-status-model').HarnessInventoryRow

test('a button of an installed harness is named by its text and its harness', () => {
  const row = {
    name: 'Claude Code',
    stateLabel: 'Ready',
    blockers: [],
    capabilities: [],
    canMakeDeviceDefault: true,
    canUseInWorkspace: true,
    offersNativeSettings: true,
    nativeSettings: false,
  } as unknown as Row
  const host = document.createElement('div')
  const dispose = render(
    () => (
      <HarnessStatusPane
        runs={[]}
        preferences={[]}
        inventoryRows={[row]}
        onMakeDeviceDefault={() => {}}
        onUseInWorkspace={() => {}}
        onSetNativeSettings={() => {}}
      />
    ),
    host
  )
  flush()
  const buttons = [...host.querySelectorAll('li button')]
  expect(buttons).toHaveLength(3)
  for (const button of buttons) {
    expect(button.getAttribute('aria-label')).toBe(`${button.textContent}: Claude Code`)
  }
  dispose()
})

const installed = (canMakeDeviceDefault: boolean) =>
  ({
    installationId: 'one',
    name: 'Claude Code',
    stateLabel: 'Ready',
    blockers: [],
    capabilities: [],
    canMakeDeviceDefault,
    canUseInWorkspace: true,
  }) as unknown as Row

test('making a harness the default keeps the keyboard in its row', () => {
  const [rows, setRows] = createSignal([installed(true)])
  const [busy, setBusy] = createSignal(false)
  let made = 0
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <HarnessStatusPane
        runs={[]}
        preferences={[]}
        inventoryRows={rows()}
        busy={busy()}
        onMakeDeviceDefault={() => {
          made += 1
          setBusy(true)
        }}
        onUseInWorkspace={() => {}}
      />
    ),
    host
  )
  flush()
  const button = (text: string) =>
    [...host.querySelectorAll('button')].find((entry) => entry.textContent === text)
  const make = button('Make computer default')!
  make.focus()
  make.click()
  flush()
  // Still there to a keyboard while it works, and a second press does nothing.
  expect(make.disabled).toBe(false)
  make.click()
  expect(made).toBe(1)
  // The inventory is read again: the same harness, now the default.
  setRows([installed(false)])
  flush()
  setBusy(false)
  flush()
  expect(button('Make computer default')).toBeUndefined()
  expect(document.activeElement?.textContent).toBe('Use for this workspace')
  dispose()
  host.remove()
})
