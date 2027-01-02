// Device workspace scope selection (ADR 0011; docs/specs/desktop-auth.md).
// Before Dev mounts for a cloud workspace, the client asks the shell to select
// that workspace's Dev scope with the credential that proves membership: the
// signed-in desktop session or the guest's temporary workspace credential. The
// shell verifies membership against the cloud (or, offline, an unexpired
// cached verification by the same credential) and refuses fail-closed; the
// client never asserts a scope. A refusal never throws here. When the cloud cannot
// vouch for the workspace the shell returns to its device-local identity and Dev
// runs on that, so local features need neither an account nor the cloud.
import type { DesktopSession } from '@adea-ai/auth/desktop'
import type { Scope } from '@adea-ai/types/dev-runtime'

import { invoke as bridgeInvoke } from './desktop-bridge'

export type DevScopeCredential =
  | Readonly<{ kind: 'desktop'; session: DesktopSession }>
  | Readonly<{ kind: 'temporary'; credential: string }>

export type DevScopeSelection =
  | Readonly<{
      ok: true
      workspaceId: string
      scope: Scope
      kind: 'guest' | 'device' | 'cloud'
    }>
  | Readonly<{ ok: false; workspaceId: string; code: string; message: string }>

/** The desktop credential that proves workspace membership, preferring the
 *  signed-in session over a guest credential. */
export function devScopeCredential(
  session: DesktopSession | undefined,
  temporaryCredential: string | null | undefined
): DevScopeCredential | undefined {
  if (session) return { kind: 'desktop', session }
  if (temporaryCredential) return { kind: 'temporary', credential: temporaryCredential }
  return undefined
}

/** The shell prefixes typed refusals with their Dev error code ([a-z_]+: ). */
function refusalCode(message: string): string {
  const text = typeof message === 'string' ? message : String(message)
  let end = 0
  for (;;) {
    const char = text.charCodeAt(end)
    if (char === 58)
      return end > 0 && text.charCodeAt(end + 1) === 32 ? text.slice(0, end) : 'unavailable'
    if (!((char >= 97 && char <= 122) || char === 95)) return 'unavailable'
    end += 1
  }
}

function refusalOf(workspaceId: string, error: unknown): DevScopeSelection {
  const message = error instanceof Error ? error.message : 'workspace scope selection failed'
  return { ok: false, workspaceId, code: refusalCode(message), message }
}

type DeviceLocalScopeSelection =
  | Readonly<{ ok: true; scope: Scope; kind: 'guest' }>
  | Readonly<{ ok: false; code: string; message: string }>

export type DesktopDevScopeSelector = Readonly<{
  /** Read the already-authorized local/device scope without changing persisted selection. */
  selectForStartup(): Promise<DevScopeSelection>
  /** Explicit local-only selection; never consults the current cloud credential. */
  selectDeviceLocal(): Promise<DeviceLocalScopeSelection>
  /** Always asks the shell (a switch, a bootstrap, a credential change). */
  select(workspaceId: string, credential?: DevScopeCredential): Promise<DevScopeSelection>
  /** The latest selection when it is for this workspace; otherwise selects.
   *  Dev mounts await this so every path into a workspace — including a
   *  store switch that bypassed `select` — runs under its verified scope. */
  ensure(workspaceId: string): Promise<DevScopeSelection>
}>

const superseded = (workspaceId: string): DevScopeSelection => ({
  ok: false,
  workspaceId,
  code: 'identity_mismatch',
  message: 'a newer workspace selection superseded this request',
})

export function createDesktopDevScopeSelector(options: {
  credential: () => DevScopeCredential | undefined
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  /** Runs once the shell works in a signed-in workspace, before Dev reads anything there. */
  onAccountWorkspace?: (workspaceId: string, session: DesktopSession) => Promise<void>
}): DesktopDevScopeSelector {
  const invoke = options.invoke ?? bridgeInvoke
  let latestWorkspaceId: string | undefined
  let latestSelection: Promise<DevScopeSelection> | undefined
  let generation = 0

  /** The cloud could not vouch for this workspace (unreachable, credential reset, no credential).
   *  Local features never wait on it: the shell returns to its own device-local identity, which
   *  needs no account, and Dev binds to that. A shell that cannot (older, or a paired cloud
   *  binding for another workspace holds the scope) keeps the typed refusal. */
  async function fallBackToDevice(
    workspaceId: string,
    refusal: DevScopeSelection,
    request: number
  ): Promise<DevScopeSelection> {
    if (request !== generation) return superseded(workspaceId)
    // Another window may have superseded this shell selection. Never clear its
    // authority merely because this renderer has not observed that window.
    if (!refusal.ok && refusal.code === 'identity_mismatch') return refusal
    try {
      const value = await invoke<{ scope: Scope; kind: 'guest' | 'device' | 'cloud' }>(
        'desktop_identity_use_device_local'
      )
      if (request !== generation) return superseded(workspaceId)
      return value?.kind === 'guest'
        ? { ok: true as const, workspaceId, scope: value.scope, kind: 'guest' as const }
        : refusal
    } catch {
      return refusal
    }
  }

  function select(workspaceId: string, credential = options.credential()) {
    const request = ++generation
    let selection: Promise<DevScopeSelection>
    if (!credential) {
      selection = fallBackToDevice(
        workspaceId,
        {
          ok: false as const,
          workspaceId,
          code: 'unauthenticated',
          message: 'no desktop credential is available to prove workspace membership',
        },
        request
      )
    } else {
      selection = invoke<{ scope: Scope; kind: 'guest' | 'device' | 'cloud' }>(
        'desktop_identity_select_workspace',
        { workspaceId, credential }
      ).then(
        (value) => {
          if (request !== generation) return superseded(workspaceId)
          const scope = value.scope
          if (scope.workspaceId !== workspaceId)
            return {
              ok: false as const,
              workspaceId,
              code: 'identity_mismatch',
              message: 'the shell selected a different workspace scope',
            }
          if (credential.kind === 'desktop') {
            const onAccountWorkspace = options.onAccountWorkspace
            if (onAccountWorkspace) {
              const pending = onAccountWorkspace(workspaceId, credential.session)
              if (pending)
                return pending.then(() =>
                  request === generation
                    ? { ok: true as const, workspaceId, scope, kind: value.kind }
                    : superseded(workspaceId)
                )
            }
          }
          return request === generation
            ? { ok: true as const, workspaceId, scope, kind: value.kind }
            : superseded(workspaceId)
        },
        (error: unknown) => fallBackToDevice(workspaceId, refusalOf(workspaceId, error), request)
      )
    }
    latestWorkspaceId = workspaceId
    latestSelection = selection
    return selection
  }

  return {
    select,
    async selectForStartup() {
      const request = ++generation
      latestWorkspaceId = undefined
      latestSelection = undefined
      const value = await invoke<{ scope: Scope; kind: 'guest' | 'device' | 'cloud' }>(
        'desktop_identity_startup_scope'
      )
      if (request !== generation) return superseded(value.scope.workspaceId)
      const kind = value.kind
      if (kind === 'cloud')
        return {
          ok: false,
          workspaceId: value.scope.workspaceId,
          code: 'identity_mismatch',
          message: 'a paired cloud binding requires its existing workspace flow',
        }
      const scope = value.scope
      const result = {
        ok: true as const,
        workspaceId: scope.workspaceId,
        scope,
        kind,
      }
      latestWorkspaceId = result.workspaceId
      latestSelection = Promise.resolve(result)
      return result
    },
    async selectDeviceLocal(): Promise<DeviceLocalScopeSelection> {
      const request = ++generation
      latestWorkspaceId = undefined
      latestSelection = undefined
      try {
        const value = await invoke<{ scope: Scope; kind: 'guest' | 'device' | 'cloud' }>(
          'desktop_identity_use_device_local'
        )
        if (request !== generation)
          return {
            ok: false,
            code: 'identity_mismatch',
            message: 'a newer workspace selection superseded this request',
          }
        if (value?.kind !== 'guest')
          return {
            ok: false,
            code: 'identity_mismatch',
            message: 'the shell did not select its device-local identity',
          }
        const scope = value.scope
        const result = {
          ok: true as const,
          workspaceId: scope.workspaceId,
          scope,
          kind: 'guest' as const,
        }
        latestWorkspaceId = result.workspaceId
        latestSelection = Promise.resolve(result)
        return result
      } catch {
        return {
          ok: false,
          code: 'unavailable',
          message: 'the device-local identity is unavailable',
        }
      }
    },
    ensure(workspaceId) {
      if (latestSelection !== undefined && latestWorkspaceId === workspaceId) return latestSelection
      return select(workspaceId)
    },
  }
}
