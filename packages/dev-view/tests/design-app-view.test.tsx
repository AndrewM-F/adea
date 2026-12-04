// The Design app as a person sees it: saved canvases grouped by tool, the agent switches save the
// design tool's MCP server, and a refused save shows why and keeps the last saved state. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DesignApp } = await import('../src/design-app/app')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

type State = { canvases: unknown[]; connections: unknown[] }

const saved: State = {
  canvases: [
    { id: 'c1', provider: 'claude-design', name: 'App', url: 'https://claude.ai/artifact/abc' },
    { id: 'c2', provider: 'figma', name: 'Kit', url: 'https://www.figma.com/design/k/Kit' },
  ],
  connections: [],
}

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
    if (Date.now() > deadline) throw new Error(`Design never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function mount(runtime: DevRuntimeService, openExternal?: (url: string) => void) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(
    render(() => <DesignApp runtime={runtime} openExternal={openExternal} />, container)
  )
  const text = () => container.textContent ?? ''
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
    )
  const switchFor = (label: string) =>
    [...container.querySelectorAll<HTMLElement>('[role="switch"], input[type="checkbox"]')].find(
      (candidate) => (candidate.closest('label, [data-slot]')?.textContent ?? '').includes(label)
    )
  return { container, text, button, switchFor }
}

describe('Design app view', () => {
  test('lists saved canvases under their tool', async () => {
    const view = mount(fakeRuntime().runtime)
    await waitFor(() => view.text().includes('Kit'), 'the saved canvases')
    const groups = [...view.container.querySelectorAll('.dev-design__group-title')].map(
      (heading) => heading.textContent
    )
    expect(groups).toEqual(['Claude Design', 'Figma', 'Agents'])
    expect(view.text()).toContain('Pick a canvas')
  })

  test('removing a canvas saves the list without it', async () => {
    const { runtime, saves } = fakeRuntime()
    const view = mount(runtime)
    await waitFor(() => view.text().includes('Kit'), 'the saved canvases')
    view.button('Remove Kit')?.click()
    await waitFor(() => saves.length === 1, 'a save')
    expect(saves[0]!.canvases).toEqual([saved.canvases[0]])
    await waitFor(() => !view.text().includes('Kit'), 'the list without Kit')
  })

  test("the Figma switch saves Figma's MCP server for agents", async () => {
    const { runtime, saves } = fakeRuntime()
    const view = mount(runtime)
    await waitFor(() => view.text().includes('Kit'), 'the saved canvases')
    const figma = view.switchFor('Figma')
    expect(figma).toBeDefined()
    figma!.click()
    await waitFor(() => saves.length === 1, 'a save')
    expect(saves[0]!.connections).toEqual([
      { provider: 'figma', name: 'figma', mcpUrl: 'https://mcp.figma.com/mcp', agents: true },
    ])
  })

  test('a Claude Design canvas opens in your browser, since its human check fails in Adea', async () => {
    const opened: string[] = []
    const view = mount(fakeRuntime().runtime, (url) => opened.push(url))
    await waitFor(() => view.text().includes('Kit'), 'the saved canvases')
    view.button('App')?.click()
    await waitFor(() => view.text().includes('Opened in your browser'), 'the opened note')
    expect(opened).toEqual(['https://claude.ai/artifact/abc'])
    view.button('Open again')?.click()
    expect(opened).toEqual(['https://claude.ai/artifact/abc', 'https://claude.ai/artifact/abc'])
  })

  test('without a system browser a Claude Design canvas still opens in the built-in one', async () => {
    const view = mount(fakeRuntime().runtime)
    await waitFor(() => view.text().includes('Kit'), 'the saved canvases')
    view.button('App')?.click()
    await waitFor(() => !view.text().includes('Pick a canvas'), 'the canvas')
    expect(view.text()).not.toContain('Opened in your browser')
  })

  test('a refused save says why and keeps the saved list', async () => {
    const { runtime } = fakeRuntime({ refuseSave: true })
    const view = mount(runtime)
    await waitFor(() => view.text().includes('Kit'), 'the saved canvases')
    view.button('Remove Kit')?.click()
    await waitFor(() => view.text().includes('The disk is full.'), 'the error')
    expect(view.text()).toContain('Kit')
  })
})
