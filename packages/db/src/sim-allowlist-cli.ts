import type { SimAllowlistScope } from './sim-allowlist'
import { SIM_SURFACES } from './sim-launch-sessions'

/**
 * Request parsing and resolution for the hosted Agent Sim allowlist operator, run through
 * `sim-allowlist-run.ts` by the guarded operator command.
 *
 * It resolves the active workspaces owned by one Better Auth email, narrows them by name when one
 * is given, and grants or revokes the named surfaces through `grantSimAllowlist` and
 * `revokeSimAllowlist`, so every change takes the same locks and sweeps as the store. It refuses
 * anything but exactly one workspace and prints workspace names and outcomes only.
 */
export type SimAllowlistRequest = Readonly<{
  action: 'grant' | 'revoke'
  ownerEmail: string
  workspaceName: string | null
  surfaces: readonly string[]
}>

const EMAIL = /^[^\s@]+@[^\s@]+$/

export function parseSimAllowlistRequest(environment: NodeJS.ProcessEnv): SimAllowlistRequest {
  const action = environment.SIM_ALLOWLIST_ACTION
  if (action !== 'grant' && action !== 'revoke') {
    throw new Error('SIM_ALLOWLIST_ACTION must be grant or revoke')
  }
  const ownerEmail = (environment.SIM_ALLOWLIST_OWNER_EMAIL ?? '').trim()
  if (!EMAIL.test(ownerEmail)) throw new Error('SIM_ALLOWLIST_OWNER_EMAIL must be an email address')
  const workspaceName = (environment.SIM_ALLOWLIST_WORKSPACE_NAME ?? '').trim() || null
  const requested = (environment.SIM_ALLOWLIST_SURFACES ?? '').trim()
  const surfaces = requested
    ? [...new Set(requested.split(',').map((surface) => surface.trim()))]
    : [...SIM_SURFACES]
  for (const surface of surfaces) {
    if (!(SIM_SURFACES as readonly string[]).includes(surface)) {
      throw new Error(`Unknown Sim surface: ${surface}`)
    }
  }
  return { action, ownerEmail, workspaceName, surfaces }
}

export type OwnedWorkspace = Readonly<{ id: string; name: string }>

export type SimAllowlistOperations = Readonly<{
  ownedWorkspaces: (ownerEmail: string) => Promise<readonly OwnedWorkspace[]>
  change: (action: SimAllowlistRequest['action'], scope: SimAllowlistScope) => Promise<boolean>
  log: (line: string) => void
}>

/** Applies one request: exactly one matching workspace, then each surface in order. */
export async function runSimAllowlistRequest(
  request: SimAllowlistRequest,
  operations: SimAllowlistOperations
): Promise<void> {
  const owned = await operations.ownedWorkspaces(request.ownerEmail)
  const matches = request.workspaceName
    ? owned.filter((workspace) => workspace.name === request.workspaceName)
    : owned
  if (matches.length !== 1) {
    const names = owned.map((workspace) => JSON.stringify(workspace.name)).join(', ') || 'none'
    throw new Error(
      `Expected exactly one active workspace, found ${matches.length}. Owned workspaces: ${names}`
    )
  }
  const [workspace] = matches
  for (const surface of request.surfaces) {
    const changed = await operations.change(request.action, { workspaceId: workspace.id, surface })
    operations.log(
      `${request.action} ${surface} for ${JSON.stringify(workspace.name)}: ${changed ? 'changed' : 'unchanged'}`
    )
  }
}
