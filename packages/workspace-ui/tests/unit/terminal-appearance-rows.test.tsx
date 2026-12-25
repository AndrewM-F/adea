// The Cursor row in Appearance › Terminal: the three styles and Blink sit in one control run beside
// the title, and a pick reaches the shared terminal preferences.
import { afterAll, afterEach, expect, test } from 'bun:test'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { TerminalAppearanceRows } = await import('../../src/terminal-settings')
const { HostShellSetting } = await import('../../src/host-shell-setting')
const { toolbarPreferences } = await import('@adea-ai/dev-view/terminal-preferences')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the cursor styles and Blink share one row of compact controls', async () => {
  dispose = render(() => <TerminalAppearanceRows />, document.body)
  await settle()
  const group = document.querySelector('[aria-label="Cursor style"]')!
  const styles = [...group.querySelectorAll('button')]
  expect(styles.map((button) => button.getAttribute('aria-label'))).toEqual([
    'Bar',
    'Block',
    'Underline',
  ])
  // Glyph buttons, no visible words: the run stays narrow enough to sit beside the title.
  expect(styles.every((button) => (button.textContent ?? '').trim() === '')).toBe(true)
  const blink = document.querySelector('[aria-label="Blink cursor"]')!
  expect(blink.closest('section')).toBe(group.closest('section'))
  expect(group.parentElement).toBe(blink.closest('section')!.lastElementChild!.firstElementChild)

  const next = toolbarPreferences().appearance.cursorStyle === 'block' ? 'Underline' : 'Block'
  styles.find((button) => button.getAttribute('aria-label') === next)!.click()
  await settle()
  expect(toolbarPreferences().appearance.cursorStyle).toBe(next.toLowerCase())
})

test.each([
  ['Appearance, Terminal', TerminalAppearanceRows],
  ['Machines, Execution', HostShellSetting],
])('%s: Default shell appears once the runtime is ready', async (_name, Row) => {
  const [scope, setScope] = createSignal<
    { accountId: string; workspaceId: string; runtimeNodeId: string } | undefined
  >(undefined)
  let reads = 0
  const runtime = {
    preferenceScope: scope,
    execute: async (command: { operation: string; requestId: string }) => {
      reads += 1
      return {
        ok: true,
        operation: command.operation,
        requestId: command.requestId,
        value: { items: [{ id: 'fish', label: 'fish', login: false }] },
      }
    },
  } as unknown as DevRuntimeService
  dispose = render(() => <Row runtime={runtime} />, document.body)
  await settle()
  expect(document.querySelector('[aria-label^="Default shell"]')).toBeNull()
  setScope({
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  })
  await settle()
  await settle()
  expect(document.querySelector('[aria-label^="Default shell"]')).not.toBeNull()
  expect(reads).toBe(1)
})
