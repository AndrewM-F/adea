// Installed harnesses share their button texts: each button's name starts with the text on it
// (voice control) and says the harness it acts on (a screen reader's list of buttons).
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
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
