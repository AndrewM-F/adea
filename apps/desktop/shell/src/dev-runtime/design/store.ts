// The Design app's state on this device: the canvases a person keeps in the Design view and the
// design tools whose MCP servers every harness launch receives. One small JSON file under the data
// dir, written durably; a missing or unreadable file reads as nothing saved, so a damaged file can
// never hand a launch an MCP server nobody turned on. The next save keeps a damaged file aside.
import { join } from 'node:path'

import {
  decodeDesignState,
  designMcpServers,
  emptyDesignState,
  type DesignMcpServer,
  type DesignState,
} from '../../../../../../packages/types/src/dev-runtime'
import { openStateFile, type StateFile } from '../../state-file'

export type DesignStore = Readonly<{
  state(): DesignState
  save(next: DesignState): DesignState
  /** The MCP servers a harness launch receives now: connections turned on for agents. */
  mcpServers(): readonly DesignMcpServer[]
}>

export function designStatePath(dataDir: string): string {
  return join(dataDir, 'design', 'state.json')
}

export function createDesignStore(input: Readonly<{ path: string }>): DesignStore {
  let current: DesignState | undefined
  let opened: StateFile | undefined
  const file = () =>
    (opened ??= openStateFile(input.path, {
      label: 'Your Design canvases and connections',
      // The file has no version yet: one that names any is a newer build's.
      versionKey: 'version',
      newest: 0,
    }))

  function load(): DesignState {
    if (current) return current
    current = emptyDesignState
    const { value, markDamaged } = file()
    try {
      if (value) current = decodeDesignState(value, 'design')
    } catch {
      markDamaged()
    }
    return current
  }

  return {
    state: load,
    save(next) {
      const decoded = decodeDesignState(next, 'design')
      const stored: DesignState = {
        canvases: decoded.canvases.map(({ id, provider, name, url }) => ({
          id,
          provider,
          name,
          url,
        })),
        connections: decoded.connections.map(({ provider, name, mcpUrl, agents }) => ({
          provider,
          name,
          mcpUrl,
          agents,
        })),
      }
      load()
      file().write(`${JSON.stringify(stored, null, 2)}\n`)
      current = stored
      return stored
    },
    mcpServers: () => designMcpServers(load()),
  }
}
