// Design tools state changes: the agent switches add or flip one connection, and custom servers
// need a safe URL and a free name.
import { describe, expect, test } from 'bun:test'

import {
  addServer,
  customConnections,
  officialConnection,
  removeServer,
  setConnectionAgents,
} from '../src/design-app/model'

const empty = { canvases: [], connections: [] }

describe('Design tools model', () => {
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

  test('a server added under an official name is listed, and the official switch leaves it alone', () => {
    const added = addServer(empty, { name: 'Figma', url: 'http://127.0.0.1:3845/mcp' })
    if (!added.ok) throw new Error('expected ok')
    expect(customConnections(added.state)).toEqual(added.state.connections)
    const official = officialConnection(added.state, 'figma')
    expect(official.agents).toBe(false)
    expect(() => setConnectionAgents(added.state, official, true)).toThrow('That name is taken.')
  })
})
