// The harness list of an SSH machine offers one copy button for each harness that needs a command.
// Each says which harness it is for: heard one after the other, "Copy install command" alone does
// not tell them apart. The DOM is registered before Solid loads.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { MachineSettings } = await import('../../src/machine-settings')
const { selectMachineSettingsTarget } = await import('@adea-ai/dev-view/machine-settings-target')

afterAll(async () => {
  selectMachineSettingsTarget('local')
  // Written now: once the DOM is gone, the write would hold up the next file's signals.
  flush()
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const ANSWERS: Record<string, unknown> = {
  'dev.machine.list': {
    items: [{ name: 'box', hostname: '10.0.0.4', state: 'connected', temporary: false }],
  },
  'dev.machine.harnesses': {
    items: [
      { family: 'codex', path: '/bin/codex', problem: 'no complete local package' },
      { family: 'gemini', path: null },
      { family: 'opencode', path: null },
    ],
  },
}
const runtime = {
  ready: Promise.resolve(),
  state: () => ({ status: 'ready' }),
  preferenceScope: () => ({
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }),
  execute: async (command: { operation: string; requestId: string }) => ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value: ANSWERS[command.operation] ?? { items: [] },
  }),
}

test('each copy button on an SSH machine says which harness it is for', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  selectMachineSettingsTarget('ssh:box')
  const dispose = render(
    () => (
      <MachineSettings
        section="machine-agents"
        local={{ load: async () => ({}), save: async () => undefined } as never}
        localExecutionMode={null}
        runtime={runtime as never}
        onSelectSection={() => undefined}
      />
    ),
    host
  )
  try {
    await settle()
    const names = [...host.querySelectorAll('[data-machine-harness-fix]')].map(
      (button) => button.getAttribute('aria-label') ?? button.textContent
    )
    expect(names).toEqual([
      'Copy repair command: codex',
      'Copy install command: gemini',
      'Copy install command: opencode',
    ])
    // Only the button's own words change once it is copied, so that is said as well.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => undefined },
    })
    host.querySelector<HTMLButtonElement>('[data-machine-harness-fix="gemini"]')!.click()
    await settle()
    expect(
      [...host.querySelectorAll('[role="status"]')].map((region) => region.textContent)
    ).toContain('Command copied for gemini')
  } finally {
    dispose()
    host.remove()
  }
})
