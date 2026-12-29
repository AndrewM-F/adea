// The Dev Runtime scope command family (`desktop_identity_*`), composed in the
// shell entry rather than the `commands.ts` registry because it needs the
// identity authority and the channel gateway. Every command rides the signed
// legacy invoke path of the trusted window's channel, so the renderer can
// never assert a scope: the shell verifies the presented credential before
// any binding or selection exists.
//
// A call that changes the active scope revokes every channel — including the
// caller's own. The bridge cannot re-read the one-time launch bootstrap the
// document load injected, so the reply to that authenticated call carries a
// fresh single-use bootstrap (`rehandshake`) the bridge consumes in its
// closure to open a channel under the new scope. Nothing else can obtain it:
// the request was already proven with the revoked channel's secret from the
// trusted origin.
import type { BridgeResult } from '../../commands'
import { DevAuthorityError } from '../authority'
import type { KeyringProblem } from '../vault'
import type { WorkspaceCleanup } from '../../workspace-cleanup'
import type { CarryOver } from '../carry-over'
import { ChannelRejection } from './rejection'
import type {
  DesktopIdentityAuthority,
  DesktopSessionCredential,
  Scope,
  WorkspaceMembershipCredential,
} from './identity'
import type { KeptStore } from '../../store-good-copy'
import { takeBroughtBackStore } from '../project-session/store-file'

export const IDENTITY_COMMANDS = [
  'desktop_identity_bind',
  'desktop_dev_runtime_status',
  'desktop_identity_scope',
  'desktop_identity_startup_scope',
  'desktop_identity_select_workspace',
  'desktop_identity_use_device_local',
  'desktop_identity_unbind',
  'desktop_identity_carried',
  'desktop_identity_carried_settle',
  'desktop_identity_workspace_cleanup_prepare',
  'desktop_identity_workspace_cleanup_commit',
  'desktop_identity_workspace_cleanup_cancel',
  'desktop_identity_workspace_cleanup_pending',
] as const

type IdentityCommand = (typeof IDENTITY_COMMANDS)[number]

/**
 * Whether this shell composed its Dev Runtime host. A fault is a fixed, typed reason with no
 * detail: the OS credential store's own message never reaches the renderer.
 */
export type DevRuntimeStatus =
  | Readonly<{
      status: 'ready'
      /** A damaged project and session store was brought back from its good copy. Told once. */
      broughtBack?: KeptStore
    }>
  | Readonly<{
      status: 'unavailable'
      reason: 'credential_store_unavailable'
      /** On Linux, which piece of the system keyring is missing; a fixed value, never the store's text. */
      keyringProblem?: KeyringProblem
    }>
  /** A local store the host needs is damaged, or was written by a newer Adea. It was kept as it is. */
  | Readonly<{
      status: 'unavailable'
      reason: LocalDataProblem
      /** The disk was full. The shell starts the host itself once asked again with room. */
      retrying?: true
    }>

export type LocalDataProblem = 'corrupt_state' | 'unsupported_version'

/**
 * Why the host could not read its own data, or undefined when that is not what failed. A store that
 * cannot be opened just now (`unavailable`: a full disk) is kept unread the same way.
 */
export function localDataProblem(error: unknown): LocalDataProblem | undefined {
  if (!(error instanceof DevAuthorityError)) return undefined
  if (error.code === 'unsupported_version') return error.code
  return error.code === 'corrupt_state' || error.code === 'unavailable'
    ? 'corrupt_state'
    : undefined
}

export type IdentityCommandSurface = Readonly<{
  handles(cmd: string): cmd is IdentityCommand
  invoke(cmd: IdentityCommand, args?: Record<string, unknown>): Promise<BridgeResult>
}>

/** Typed refusals keep their Dev error code at the front of the bridge error
 *  string (`<code>: <message>`), so the client can branch without parsing
 *  prose. */
function refusal(error: unknown): BridgeResult {
  if (error instanceof ChannelRejection) {
    return { ok: false, error: `${error.code}: ${error.message}` }
  }
  return {
    ok: false,
    error: error instanceof Error ? error.message : 'identity command failed',
  }
}

/**
 * Runs one identity command for the window that asked. A scope change ends every window's channel,
 * and only the asking window is told. Pop-outs load again on every scope change (bun/index.ts), so
 * after one made in a pop-out the main window must too. Whose channel it was is read first: the
 * change removes it. A pop-out goes on with a bootstrap of its own; the main window's is for the
 * page that loads now.
 */
export async function invokeIdentityCommand(
  input: Readonly<{
    commands: IdentityCommandSurface
    /** The pop-out a channel belongs to; undefined for the main window. */
    windowOf: (channelId: string) => string | undefined
    popOutBootstrap: (windowId: string) => string
    reloadMainWindow: () => void
  }>,
  cmd: IdentityCommand,
  args?: Record<string, unknown>,
  caller?: Readonly<{ channelId: string }>
): Promise<BridgeResult> {
  const popOut = caller && input.windowOf(caller.channelId)
  const result = await input.commands.invoke(cmd, args)
  if (!('rehandshake' in result) || popOut === undefined) return result
  input.reloadMainWindow()
  return { ...result, rehandshake: input.popOutBootstrap(popOut) }
}

export function createIdentityCommandSurface(input: {
  identity: DesktopIdentityAuthority
  /** Mints the next single-use launch bootstrap (the gateway's). */
  issueRehandshake: () => string
  workspaceCleanup?: () => WorkspaceCleanup
  /** The current host composition's outcome. Absent means a shell that always composes. */
  runtimeStatus?: () => DevRuntimeStatus
  /** Signed-out work that followed a sign-in. Absent means a shell that carries nothing. */
  carryOver?: Pick<CarryOver, 'waiting' | 'settle'>
}): IdentityCommandSurface {
  const { identity } = input
  // Bumped by every effective scope change; a call that observes a bump
  // revoked the caller's channel and must hand the bridge a way back in.
  let scopeEpoch = 0
  identity.onBindingChanged(() => {
    scopeEpoch += 1
  })

  const handlers: Record<IdentityCommand, (args?: Record<string, unknown>) => unknown> = {
    desktop_identity_workspace_cleanup_prepare: (args) => {
      if (!input.workspaceCleanup) throw new Error('workspace_cleanup_unavailable')
      return input
        .workspaceCleanup()
        .prepare(args?.workspaceId as string, args?.credential as WorkspaceMembershipCredential)
    },
    desktop_identity_workspace_cleanup_commit: (args) => {
      if (!input.workspaceCleanup) throw new Error('workspace_cleanup_unavailable')
      return input
        .workspaceCleanup()
        .commit(args?.operationId as string, args?.credential as WorkspaceMembershipCredential)
    },
    desktop_identity_workspace_cleanup_cancel: (args) => {
      if (!input.workspaceCleanup) throw new Error('workspace_cleanup_unavailable')
      return input
        .workspaceCleanup()
        .cancel(args?.operationId as string, args?.credential as WorkspaceMembershipCredential)
    },
    desktop_identity_workspace_cleanup_pending: () => {
      if (!input.workspaceCleanup) throw new Error('workspace_cleanup_unavailable')
      return input.workspaceCleanup().pending()
    },
    desktop_dev_runtime_status: () => {
      const status = input.runtimeStatus ? input.runtimeStatus() : { status: 'ready' as const }
      if (status.status !== 'ready') return status
      const broughtBack = takeBroughtBackStore()
      return broughtBack ? { ...status, broughtBack } : status
    },
    desktop_identity_bind: (args) => {
      const session = args?.session as DesktopSessionCredential | undefined
      const claimed = args?.claimed as Scope | undefined
      if (!session || !claimed) throw new Error('identity bind requires session and claimed scope')
      return identity.bind({ session, claimed })
    },
    // The device-local identity means this always answers: a signed-out
    // shell projects its guest scope, so the Dev View works with no account.
    desktop_identity_scope: () => identity.currentScope(),
    // Read existing authority, without changing a saved guest workspace or dialing cloud.
    desktop_identity_startup_scope: async () => {
      const scope = identity.currentScope()
      const kind = identity.identityKind()
      // Device selection is retained after expiry for host consistency, but it
      // is not eligible until refreshed. This check is local for guest/device;
      // never perform a paired-cloud network recheck on the startup fast path.
      if (kind !== 'cloud') await identity.ensureNodeEligible()
      identity.assertCommandScope(scope)
      if (kind !== identity.identityKind())
        throw new ChannelRejection(
          'identity_mismatch',
          'the startup identity changed while being checked',
          409
        )
      return { scope, kind }
    },
    desktop_identity_select_workspace: (args) =>
      identity.selectWorkspace({
        workspaceId: args?.workspaceId as string,
        credential: args?.credential as WorkspaceMembershipCredential,
      }),
    // The local-first fallback when the cloud cannot vouch for a workspace: the
    // shell returns to its own device-local identity, which needs no credential.
    desktop_identity_use_device_local: () => identity.useDeviceLocal(),
    desktop_identity_unbind: () => {
      identity.unbind('owner sign-out')
      return null
    },
    // What the window does for projects that followed a sign-in: names only the workspace in use.
    desktop_identity_carried: () =>
      input.carryOver?.waiting(identity.currentScope().workspaceId) ?? { moves: [], projects: [] },
    desktop_identity_carried_settle: (args) => {
      const { workspaceId, projectIds } = args ?? {}
      if (
        workspaceId !== identity.currentScope().workspaceId ||
        !Array.isArray(projectIds) ||
        !projectIds.every((id) => typeof id === 'string')
      )
        throw new Error('invalid carried projects')
      input.carryOver?.settle(workspaceId as string, projectIds)
      return null
    },
  }

  return {
    handles(cmd): cmd is IdentityCommand {
      return (IDENTITY_COMMANDS as readonly string[]).includes(cmd)
    },
    async invoke(cmd, args) {
      const before = scopeEpoch
      try {
        const value = (await handlers[cmd](args)) ?? null
        return scopeEpoch === before
          ? { ok: true, value }
          : { ok: true, value, rehandshake: input.issueRehandshake() }
      } catch (error) {
        return refusal(error)
      }
    },
  }
}
