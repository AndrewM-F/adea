// Backend-only composition of the verified Roam runtime and the current
// desktop profile's local identity. No renderer credentials, host choice,
// implicit workspace mapping, writes, or alternate source.
import { randomUUID } from 'node:crypto'

import type { LocalAgentRequest } from '../../../../../packages/api-client/src/local-agent'
import type { DesktopIdentityAuthority, Scope } from '../dev-runtime/channel/identity'
import {
  createBoundRoamPilotPort,
  routeLocalRoamPilot,
  roamPilotUnavailable,
  type RoamPilotWorkspaceMapping,
} from '../local-agent/roam-pilot'
import type { createDesktopRoamHost } from './roam-desktop-host'
import type { LocalRoamHostBinding } from './roam-identity-binding'
import { openOwnedLocalRoamIdentityBinding } from './roam-identity-storage'
import { createRoamReadCompanion, type RoamReadCompanionDescriptor } from './roam-native-reader'
import type { StagedRoamRelease } from './roam-release'

type HostOwner = Pick<
  NonNullable<ReturnType<typeof createDesktopRoamHost>>,
  'currentHost' | 'refresh'
>
type LocalAuthority = Pick<
  DesktopIdentityAuthority,
  'currentScope' | 'assertCommandScope' | 'assertLocalNodeEligible' | 'onBindingChanged'
>
type Options = Readonly<{
  enabled: boolean
  host: HostOwner
  identity: LocalAuthority
  release: StagedRoamRelease
  companion: RoamReadCompanionDescriptor
}>

const sameScope = (left: Scope, right: Scope) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.runtimeNodeId === right.runtimeNodeId

const sameHost = (left: LocalRoamHostBinding, right: LocalRoamHostBinding | undefined): boolean =>
  !!right &&
  left.instanceId === right.instanceId &&
  left.generation === right.generation &&
  left.port === right.port &&
  sameScope(left.scope, right.scope)

function eligibleScope(identity: LocalAuthority): Scope | undefined {
  try {
    const scope = identity.currentScope()
    identity.assertCommandScope(scope)
    identity.assertLocalNodeEligible()
    return { ...scope }
  } catch {
    return undefined
  }
}

function eligibleHost(
  options: Pick<Options, 'host' | 'identity'>
): LocalRoamHostBinding | undefined {
  const scope = eligibleScope(options.identity)
  if (!scope) return undefined
  try {
    const host = options.host.currentHost()
    return host && sameScope(scope, host.scope) ? { ...host, scope: { ...host.scope } } : undefined
  } catch {
    return undefined
  }
}

/** @public Open the read-only pilot only for an explicitly selected, verified
 * local owner. The product owner passes the packaging receipt, not a renderer
 * path. The optional OS-port seams are the existing identity adapter's fixture
 * ports; the desktop caller uses the default profile-scoped keychain/fence.
 * Opening does not launch a host, acquire a sign-in, or select a workspace.
 */
export async function openDesktopRoamReadPilot(
  options: Options,
  openKeychain?: Parameters<typeof openOwnedLocalRoamIdentityBinding>[1],
  openFence?: Parameters<typeof openOwnedLocalRoamIdentityBinding>[2]
) {
  if (!options.enabled) return undefined
  const { identity, host, release, companion } = options
  const owners = { identity, host }
  const before = eligibleHost(owners)
  if (!before) return undefined
  const reader = createRoamReadCompanion(release, companion)
  if (!reader) return undefined
  try {
    if (!sameHost(before, await host.refresh()) || !sameHost(before, eligibleHost(owners)))
      return undefined
  } catch {
    return undefined
  }
  const binding = await openOwnedLocalRoamIdentityBinding(
    { host, identity, verifyNative: reader.verifyNative },
    openKeychain,
    openFence
  )
  if (!binding) return undefined
  if (!sameHost(before, eligibleHost(owners))) {
    binding.dispose()
    return undefined
  }

  let closed = false
  let phase: 'request' | 'control' | undefined
  let epoch = 0
  let mapping: RoamPilotWorkspaceMapping | undefined
  let mappedHost: LocalRoamHostBinding | undefined
  let pilot: ReturnType<typeof createBoundRoamPilotPort> | undefined

  const invalidate = () => {
    epoch++
    mapping = undefined
    mappedHost = undefined
    pilot = undefined
  }
  const unsubscribe = identity.onBindingChanged(invalidate)
  const currentHost = () => (closed ? undefined : eligibleHost(owners))
  const currentScope = () => {
    if (closed) return undefined
    const scope = eligibleScope(identity)
    if (mapping && (!scope || !sameScope(mapping.scope, scope))) invalidate()
    return scope
  }
  const currentMapping = () => {
    if (!currentScope()) return undefined
    const owner = currentHost()
    if (!owner || !mapping || !mappedHost) return undefined
    if (!sameHost(mappedHost, owner)) {
      invalidate()
      return undefined
    }
    return { ...mapping, scope: { ...mapping.scope } }
  }
  const stillCurrent = (expected: LocalRoamHostBinding, signal: AbortSignal, started: number) =>
    !signal.aborted && started === epoch && sameHost(expected, currentHost())
  // This released RolePlaces reader proves workspace association through a
  // visible session row. Empty results do not distinguish a fresh workspace
  // from an invisible one, so the pilot must refuse instead of inferring access.
  const discover = async (...args: Parameters<typeof reader.discover>) => {
    const reply = await reader.discover(...args)
    return reply?.value.kind === 'sessions' &&
      Array.isArray(reply.value.value) &&
      reply.value.value.length > 0
      ? reply
      : undefined
  }

  // The native handoff and association owner must retain the exact host
  // observed at initiation. A delayed selection cannot bind a new Adea scope.
  const bindNativeHandoff = async (
    handoff: Readonly<{ host: LocalRoamHostBinding; credential: string }>,
    signal: AbortSignal
  ): Promise<boolean> => {
    if (closed || phase === 'control') return false
    invalidate()
    const expected = { ...handoff.host, scope: { ...handoff.host.scope } }
    const started = epoch
    if (phase || !stillCurrent(expected, signal, started)) return false
    phase = 'control'
    try {
      const result = await binding.bind(handoff.credential, signal)
      return result.kind === 'available' && stillCurrent(expected, signal, started)
    } catch {
      return false
    } finally {
      phase = undefined
    }
  }

  const selectWorkspace = async (
    selection: Readonly<{ host: LocalRoamHostBinding; nativeWorkspaceId: string }>,
    signal: AbortSignal
  ): Promise<boolean> => {
    if (closed || phase === 'control') return false
    invalidate()
    const expected = { ...selection.host, scope: { ...selection.host.scope } }
    const nativeWorkspaceId = selection.nativeWorkspaceId
    const started = epoch
    if (
      phase ||
      !stillCurrent(expected, signal, started) ||
      typeof nativeWorkspaceId !== 'string' ||
      nativeWorkspaceId.length === 0 ||
      Buffer.byteLength(nativeWorkspaceId) > 256
    )
      return false
    phase = 'control'
    try {
      // This is an explicit product-owner association, not discovery of a
      // product/native identity equivalence. The native same-link adapter
      // independently proves read authority within that exact native workspace.
      const proof = await binding.read(signal, async (selected, credential, readSignal) => {
        if (!sameHost(expected, selected) || !stillCurrent(expected, readSignal, started))
          return undefined
        return discover(selected.port, credential, nativeWorkspaceId, readSignal)
      })
      if (
        proof.kind !== 'available' ||
        proof.value.kind !== 'sessions' ||
        !stillCurrent(expected, signal, started)
      )
        return false
      mappedHost = expected
      mapping = {
        instanceId: expected.instanceId,
        nativeWorkspaceId,
        scope: { ...expected.scope },
        revision: randomUUID(),
      }
      pilot = createBoundRoamPilotPort({
        enabled: () => !!currentMapping(),
        workspaceId: expected.scope.workspaceId,
        currentScope,
        currentMapping,
        identity: binding,
        discover,
        readSelected: reader.readSelected,
      })
      return true
    } catch {
      return false
    } finally {
      phase = undefined
    }
  }

  return {
    bindNativeHandoff,
    selectWorkspace,
    async clearAfterNativeRevocation() {
      if (closed || phase === 'control') return false
      invalidate()
      if (phase) return false
      phase = 'control'
      try {
        // Native revocation is performed separately by the selected owner;
        // this operation only retires the dedicated local profile slot.
        return await binding.clear()
      } finally {
        phase = undefined
      }
    },
    request(request: LocalAgentRequest) {
      if (closed || phase || !pilot || !currentMapping())
        return routeLocalRoamPilot(request, undefined)
      // Preserve one in-flight slot even when a mapping is invalidated. An
      // already-running native request must settle before another is admitted.
      phase = 'request'
      try {
        const result = routeLocalRoamPilot(request, pilot)
        if (!result) {
          phase = undefined
          return undefined
        }
        return result.finally(() => {
          phase = undefined
        })
      } catch {
        phase = undefined
        return Promise.resolve(roamPilotUnavailable())
      }
    },
    dispose() {
      if (closed) return
      closed = true
      invalidate()
      binding.dispose()
      unsubscribe()
    },
  }
}
