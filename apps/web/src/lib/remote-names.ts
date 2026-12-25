import { MachineNotConnectedError } from '@adea-ai/api-client'

import { connectRemoteWorkspace, type RemoteWorkspaceAccess } from './remote-relay'

/** Connects this browser to a workspace, which gives it the key its names are sealed with. */
type ConnectWorkspace = (
  workspace: Readonly<{ id: string; isPersonal?: boolean; canDelete?: boolean }>
) => Promise<RemoteWorkspaceAccess>

/** How long a list with names this browser cannot open waits before it tries to connect again. */
const TRY_AGAIN_MS = 2 * 60_000

/** A write that names something, in a workspace none of whose computers approved this browser. */
export class NamesNeedApprovalError extends Error {
  constructor() {
    super('Approve this browser on one of your computers first.')
    this.name = 'NamesNeedApprovalError'
  }
}

/** Reads and writes the sealed names of workspaces no page has connected to yet. */
export function createRemoteNames(connect: ConnectWorkspace, now: () => number = Date.now) {
  const tried = new Map<string, number>()
  return {
    /** A list as read, or read again once this browser can open the names it could not. */
    async opened<T extends Readonly<{ unopened?: true }>>(
      workspace: Parameters<ConnectWorkspace>[0],
      read: () => Promise<readonly T[]>
    ): Promise<readonly T[]> {
      const rows = await read()
      if (!rows.some((row) => row.unopened)) return rows
      const last = tried.get(workspace.id)
      if (last !== undefined && now() - last < TRY_AGAIN_MS) return rows
      tried.set(workspace.id, now())
      const access = await connect(workspace).catch(() => undefined)
      return access === undefined || access === 'needs_approval' ? rows : read().catch(() => rows)
    },
    /** A write that names something, sent again once this browser holds the workspace's key. */
    async named<T>(
      workspace: Parameters<ConnectWorkspace>[0],
      write: () => Promise<T>
    ): Promise<T> {
      try {
        return await write()
      } catch (error) {
        if (!(error instanceof MachineNotConnectedError)) throw error
        if ((await connect(workspace)) === 'needs_approval') throw new NamesNeedApprovalError()
        return write()
      }
    },
  }
}

export const remoteNames = createRemoteNames(connectRemoteWorkspace)
