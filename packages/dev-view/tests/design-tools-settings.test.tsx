// Settings › Design tools as a person sees it: the Figma and Canva switches save that tool's MCP
// server for agents, a custom server can be removed, and a refused save says why and keeps the
// saved state. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. Bun's module mocks last
// for the whole process, so the mock keeps every real export and the real module goes back once
// this file is done. The exports are copied before the mock goes in, because mocking patches the
// live module namespace in place.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))
afterAll(() => {
  void mock.module(TOAST_MODULE, () => realToastModule)
})

const { render } = await import('@solidjs/web')
const { DesignToolsSettings } = await import('../src/design-app/design-tools-settings')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

type State = { canvases: unknown[]; connections: unknown[] }

const penpot = {
  provider: 'other',
  name: 'penpot',
  mcpUrl: 'http://127.0.0.1:4401/mcp',
  agents: true,
}
const saved: State = { canvases: [], connections: [penpot] }

function fakeRuntime(options: { refuseSave?: boolean; refuseReads?: number } = {}) {
  const saves: State[] = []
  let current = saved
  let refusedReads = options.refuseReads ?? 0
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: State }) => {
      if (command.operation === 'dev.design.state' && refusedReads-- > 0)
        return { ok: false, error: { code: 'unavailable', message: 'The runtime is busy.' } }
      if (command.operation === 'dev.design.state') return { ok: true, value: current }
      if (command.operation === 'dev.design.save') {
        saves.push(command.body)
        if (options.refuseSave)
          return { ok: false, error: { code: 'invalid_state', message: 'The disk is full.' } }
        current = command.body
        return { ok: true, value: current }
      }
      return { ok: false, error: { code: 'unavailable', message: 'not in this test' } }
    },
  } as unknown as DevRuntimeService
  /** Another window's change: this one has not read it. */
  const changeElsewhere = (next: State) => {
    current = next
  }
  return { runtime, saves, changeElsewhere }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Design tools never showed ${what}`)
    await pause(10)
  }
}

function mount(runtime?: DevRuntimeService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <DesignToolsSettings runtime={runtime} />, container))
  const text = () => container.textContent ?? ''
  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`) ??
    [...container.querySelectorAll<HTMLElement>('[role="switch"], input[type="checkbox"]')].find(
      (candidate) => candidate.closest('[aria-label]')?.getAttribute('aria-label') === label
    )
  return { container, text, byLabel }
}

describe('Design tools settings', () => {
  test('offers Figma and Canva and lists the saved custom server', async () => {
    const view = mount(fakeRuntime().runtime)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
    expect(view.text()).toContain('Figma')
    expect(view.text()).toContain('Canva')
    expect(view.text()).toContain('https://mcp.figma.com/mcp')
  })

  test("the Figma switch saves Figma's MCP server for agents", async () => {
    const { runtime, saves } = fakeRuntime()
    const view = mount(runtime)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
    const figma = view.byLabel('Figma for agents')
    expect(figma).toBeDefined()
    figma!.click()
    await waitFor(() => saves.length === 1, 'a save')
    expect(saves[0]!.connections).toEqual([
      penpot,
      { provider: 'figma', name: 'figma', mcpUrl: 'https://mcp.figma.com/mcp', agents: true },
    ])
  })

  test('removing a custom server saves the list without it', async () => {
    const { runtime, saves } = fakeRuntime()
    const view = mount(runtime)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
    view.byLabel('Remove penpot')?.click()
    await waitFor(() => saves.length === 1, 'a save')
    expect(saves[0]!.connections).toEqual([])
    await waitFor(() => !view.text().includes('penpot'), 'the list without penpot')
  })

  test('a refused save says why and keeps the saved list', async () => {
    const view = mount(fakeRuntime({ refuseSave: true }).runtime)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
    view.byLabel('Remove penpot')?.click()
    await waitFor(() => toasts.includes('The disk is full.'), 'the error toast')
    expect(view.text()).not.toContain('The disk is full.')
    expect(view.text()).toContain('penpot')
  })

  test('a list that could not be read says so, and a switch then keeps every saved server', async () => {
    toasts.length = 0
    const { runtime, saves } = fakeRuntime({ refuseReads: 1 })
    const view = mount(runtime)
    await waitFor(() => toasts.includes('Design tools could not load.'), 'the failed read')
    view.byLabel('Figma for agents')!.click()
    await waitFor(() => saves.length === 1, 'a save')
    expect(saves[0]!.connections).toContainEqual(penpot)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
  })

  test('a change keeps the server another window added meanwhile', async () => {
    const { runtime, saves, changeElsewhere } = fakeRuntime()
    const view = mount(runtime)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
    const sketch = { ...penpot, name: 'sketch', mcpUrl: 'http://127.0.0.1:4402/mcp' }
    changeElsewhere({ canvases: [], connections: [penpot, sketch] })
    view.byLabel('Figma for agents')!.click()
    await waitFor(() => saves.length === 1, 'a save')
    expect(saves[0]!.connections).toContainEqual(sketch)
    await waitFor(() => view.text().includes('sketch'), 'the other server')
  })

  test('two switches turned on one after the other are both saved', async () => {
    const { runtime, saves } = fakeRuntime()
    const view = mount(runtime)
    await waitFor(() => view.text().includes('penpot'), 'the saved server')
    view.byLabel('Figma for agents')!.click()
    view.byLabel('Canva for agents')!.click()
    await waitFor(() => saves.length === 2, 'both saves')
    expect(saves[1]!.connections.map((item) => (item as { name: string }).name)).toEqual([
      'penpot',
      'figma',
      'canva',
    ])
  })

  test('without the desktop runtime it says what is needed', () => {
    const view = mount(undefined)
    expect(view.text()).toContain('Design tools need ADEA Desktop on this computer.')
  })
})
