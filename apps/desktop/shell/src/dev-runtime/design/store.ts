// The Design app's state on this device: the canvases a person keeps in the Design view and the
// design tools whose MCP servers every harness launch receives. One small JSON file under the data
// dir, written durably; a missing or unreadable file reads as nothing saved, so a damaged file can
// never hand a launch an MCP server nobody turned on.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import {
  decodeDesignState,
  designMcpServers,
  emptyDesignState,
  type DesignMcpServer,
  type DesignState,
} from '../../../../../../packages/types/src/dev-runtime'
import { writeFileDurably } from '../../durable-file'
import { readStateFile } from '../../state-file'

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

  function load(): DesignState {
    if (current) return current
    try {
      current = existsSync(input.path)
        ? decodeDesignState(readStateFile(input.path, undefined), 'design')
        : emptyDesignState
    } catch {
      current = emptyDesignState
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
      writeFileDurably(input.path, `${JSON.stringify(stored, null, 2)}\n`)
      current = stored
      return stored
    },
    mcpServers: () => designMcpServers(load()),
  }
}
