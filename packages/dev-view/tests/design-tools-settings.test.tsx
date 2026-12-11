// Settings › Design tools as a person sees it: the Figma and Canva switches save that tool's MCP
// server for agents, a custom server can be removed, and a refused save says why and keeps the
// saved state. The DOM is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DesignToolsSettings } = await import('../src/design-app/design-tools-settings')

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

function fakeRuntime(options: { refuseSave?: boolean } = {}) {
  const saves: State[] = []
  let current = saved
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: { operation: string; body: State }) => {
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
  return { runtime, saves }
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
    await new Promise((resolve) => setTimeout(resolve, 10))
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
    await waitFor(() => view.text().includes('The disk is full.'), 'the error')
    expect(view.text()).toContain('penpot')
  })

  test('without the desktop runtime it says what is needed', () => {
    const view = mount(undefined)
    expect(view.text()).toContain('Design tools need the ADEA desktop app on this computer.')
  })
})
