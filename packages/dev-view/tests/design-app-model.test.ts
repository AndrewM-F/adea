// Design app state changes: links pick their provider, duplicates reuse the saved canvas, and the
// agent switches add or flip one connection.
import { describe, expect, test } from 'bun:test'

import {
  addCanvas,
  addServer,
  canvasGroups,
  customConnections,
  defaultCanvasName,
  officialConnection,
  opensInBrowser,
  removeCanvas,
  removeServer,
  setConnectionAgents,
} from '../src/design-app/model'

const empty = { canvases: [], connections: [] }

describe('Design model', () => {
  test('a link becomes a canvas of its provider', () => {
    const added = addCanvas(empty, {
      url: ' https://www.figma.com/design/AbC/Mobile-Kit ',
      id: 'a',
    })
    expect(added.ok && added.canvas).toEqual({
      id: 'a',
      provider: 'figma',
      name: 'Mobile Kit',
      url: 'https://www.figma.com/design/AbC/Mobile-Kit',
    })
  })

  test('an opaque id names the canvas after its provider', () => {
    expect(defaultCanvasName('https://claude.ai/artifact/3HDZ1rsehA5eVz7tSpVidP')).toBe(
      'Claude Design'
    )
    expect(defaultCanvasName('https://penpot.example/view/x')).toBe('x')
  })

  test('refuses anything but https, and reuses a saved link', () => {
    expect(addCanvas(empty, { url: 'http://claude.ai/x', id: 'a' })).toEqual({
      ok: false,
      error: 'Use an https link.',
    })
    const first = addCanvas(empty, { url: 'https://claude.ai/design/p', id: 'a' })
    if (!first.ok) throw new Error('expected ok')
    const again = addCanvas(first.state, { url: 'https://claude.ai/design/p', id: 'b' })
    expect(again.ok && again.canvas.id).toBe('a')
    expect(again.ok && again.state).toBe(first.state)
  })

  test('only Claude Design canvases open in the system browser', () => {
    expect(opensInBrowser({ provider: 'claude-design' })).toBe(true)
    expect(opensInBrowser({ provider: 'figma' })).toBe(false)
    expect(opensInBrowser({ provider: 'canva' })).toBe(false)
    expect(opensInBrowser({ provider: 'other' })).toBe(false)
  })

  test('groups canvases by provider and removes one', () => {
    let state: Parameters<typeof canvasGroups>[0] = empty
    for (const [id, url] of [
      ['a', 'https://www.canva.com/design/x'],
      ['b', 'https://claude.ai/design/p'],
      ['c', 'https://www.figma.com/design/y'],
    ] as const) {
      const result = addCanvas(state, { url, id })
      if (result.ok) state = result.state
    }
    expect(canvasGroups(state).map((group) => group.provider)).toEqual([
      'claude-design',
      'figma',
      'canva',
    ])
    expect(removeCanvas(state, 'b').canvases.map((canvas) => canvas.id)).toEqual(['a', 'c'])
  })

  test('the official switches add the catalog server, then flip it', () => {
    const figma = officialConnection(empty, 'figma')
    expect(figma).toEqual({
      provider: 'figma',
      name: 'figma',
      mcpUrl: 'https://mcp.figma.com/mcp',
      agents: false,
    })
    const on = setConnectionAgents(empty, figma, true)
    expect(on.connections).toEqual([{ ...figma, agents: true }])
    const off = setConnectionAgents(on, officialConnection(on, 'figma'), false)
    expect(off.connections).toEqual([figma])
  })

  test('a custom server needs a safe URL and a free name', () => {
    expect(addServer(empty, { name: 'x', url: 'http://10.0.0.1/mcp' })).toEqual({
      ok: false,
      error: 'Use https, or http on this machine.',
    })
    const added = addServer(empty, { name: 'Penpot', url: 'http://127.0.0.1:4401/mcp' })
    if (!added.ok) throw new Error('expected ok')
    expect(customConnections(added.state)).toEqual([
      { provider: 'other', name: 'penpot', mcpUrl: 'http://127.0.0.1:4401/mcp', agents: true },
    ])
    expect(addServer(added.state, { name: 'penpot', url: 'https://x.test/mcp' })).toEqual({
      ok: false,
      error: 'That name is taken.',
    })
    expect(addServer(empty, { name: 'figma', url: 'https://x.test/mcp' }).ok).toBe(true)
    expect(removeServer(added.state, 'penpot').connections).toEqual([])
  })
})
