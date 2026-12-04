// Design app DTOs: canvases are https links, MCP servers are https or this machine's http.
import { describe, expect, test } from 'bun:test'

import {
  decodeDesignState,
  designMcpServers,
  designProviderForUrl,
  designServerName,
  isDesignMcpUrl,
} from '../src/dev-runtime-design'
import { devOperationDecoders } from '../src/dev-runtime'

const state = {
  canvases: [
    {
      id: 'c1',
      provider: 'claude-design',
      name: 'App',
      url: 'https://claude.ai/artifact/3HDZ1rsehA5eVz7tSpVidP',
    },
    { id: 'c2', provider: 'figma', name: 'Kit', url: 'https://www.figma.com/design/abc/Kit' },
  ],
  connections: [
    { provider: 'figma', name: 'figma', mcpUrl: 'https://mcp.figma.com/mcp', agents: true },
    { provider: 'other', name: 'penpot', mcpUrl: 'http://127.0.0.1:4401/mcp', agents: false },
  ],
}

describe('Design state', () => {
  test('decodes a saved state', () => {
    expect(decodeDesignState(state)).toEqual(state)
  })

  test('refuses a canvas that is not https', () => {
    const bad = { ...state, canvases: [{ ...state.canvases[0], url: 'http://claude.ai/x' }] }
    expect(() => decodeDesignState(bad)).toThrow('expected an https link')
  })

  test('refuses an MCP server over http on another machine', () => {
    const bad = {
      ...state,
      connections: [{ ...state.connections[1], mcpUrl: 'http://10.0.0.2:4401/mcp' }],
    }
    expect(() => decodeDesignState(bad)).toThrow('expected https, or http on this machine')
  })

  test('refuses duplicate canvas ids and server names', () => {
    expect(() =>
      decodeDesignState({ ...state, canvases: [state.canvases[0], state.canvases[0]] })
    ).toThrow('duplicate canvas id')
    expect(() =>
      decodeDesignState({ ...state, connections: [state.connections[0], state.connections[0]] })
    ).toThrow('duplicate server name')
  })

  test('hands only the connections turned on for agents to launches', () => {
    expect(designMcpServers(state as never)).toEqual([
      { name: 'figma', url: 'https://mcp.figma.com/mcp' },
    ])
  })

  test('the save body takes the same shapes', () => {
    expect(devOperationDecoders['dev.design.save'].request(state)).toEqual(state)
    expect(() =>
      devOperationDecoders['dev.design.save'].request({ ...state, canvases: [{ id: 'x' }] })
    ).toThrow()
  })
})

describe('Design helpers', () => {
  test('reads the provider from a link', () => {
    expect(designProviderForUrl('https://claude.ai/design/p/1')).toBe('claude-design')
    expect(designProviderForUrl('https://www.figma.com/design/abc')).toBe('figma')
    expect(designProviderForUrl('https://www.canva.com/design/x')).toBe('canva')
    expect(designProviderForUrl('https://notfigma.com/x')).toBe('other')
    expect(designProviderForUrl('not a link')).toBe('other')
  })

  test('accepts loopback http MCP servers only', () => {
    expect(isDesignMcpUrl('http://127.0.0.1:3845/mcp')).toBe(true)
    expect(isDesignMcpUrl('http://localhost:3845/mcp')).toBe(true)
    expect(isDesignMcpUrl('http://example.com/mcp')).toBe(false)
    expect(isDesignMcpUrl('https://user:pw@example.com/mcp')).toBe(false)
  })

  test('makes a harness-safe server name', () => {
    expect(designServerName('Penpot Local')).toBe('penpot-local')
    expect(designServerName('!!!')).toBe('design')
  })
})
