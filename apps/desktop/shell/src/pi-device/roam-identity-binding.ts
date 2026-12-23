// Backend-only identity binding of an already verified local Roam instance.
// The desktop's existing scope/device authority and OS keychain remain owners.
// No renderer endpoint, startup registration, network fallback or write
// admission is provided by this module.
import { randomUUID } from 'node:crypto'

import type { DesktopAuthKeychainPort } from '../desktop-auth-store'
import type { Scope } from '../dev-runtime/channel/identity'
import type { RoamHandoffFence } from './roam-identity-fence'

/** Declare this account in a dedicated profile-scoped OS credential port. */
export const ROAM_NATIVE_SIGN_IN_ACCOUNT = 'roam-native-sign-in-v1'

export type LocalRoamHostBinding = Readonly<{
  // Trusted shell's verified instance identity and current launch generation;
  // the port alone cannot identify an instance.
  instanceId: string
  generation: string
  port: number
  scope: Scope
}>

export type NativeRoamPerson = Readonly<{
  personId: string
  signInId: string
  owner: boolean
}>

type Mapping = Readonly<{
  attempt: string
  instanceId: string
  scope: Scope
  personId: string
  signInId: string
  credential: string
}>

type Result<A> = { kind: 'available'; value: A } | { kind: 'unavailable' }
type NativeRead<A> = (
  host: LocalRoamHostBinding,
  credential: string,
  signal: AbortSignal
) => Promise<{ identity: NativeRoamPerson; value: A } | undefined>

const unavailable = { kind: 'unavailable' } as const
const nonempty = (x: unknown): x is string =>
  typeof x === 'string' && x.length > 0 && x.length <= 4096

export const validRoamHandoffAttempt = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

function validScope(scope: unknown): scope is Scope {
  if (!scope || typeof scope !== 'object') return false
  const s = scope as Partial<Scope>
  return nonempty(s.accountId) && nonempty(s.workspaceId) && nonempty(s.runtimeNodeId)
}

function sameHost(left: LocalRoamHostBinding, right: LocalRoamHostBinding | undefined): boolean {
  return (
    !!right &&
    left.instanceId === right.instanceId &&
    left.generation === right.generation &&
    left.port === right.port &&
    sameScope(left.scope, right.scope)
  )
}

function validHost(host: LocalRoamHostBinding | undefined): host is LocalRoamHostBinding {
  return (
    !!host &&
    nonempty(host.instanceId) &&
    nonempty(host.generation) &&
    Number.isInteger(host.port) &&
    host.port >= 1 &&
    host.port <= 65535 &&
    validScope(host.scope)
  )
}

function validIdentity(identity: NativeRoamPerson | undefined): identity is NativeRoamPerson {
  return (
    !!identity &&
    nonempty(identity.personId) &&
    nonempty(identity.signInId) &&
    typeof identity.owner === 'boolean'
  )
}

function parseBinding(value: string | undefined): Mapping | undefined {
  if (!value) return undefined
  const m: Partial<Mapping> | null = JSON.parse(value)
  if (
    !m ||
    !validRoamHandoffAttempt(m.attempt) ||
    !nonempty(m.instanceId) ||
    !validScope(m.scope) ||
    !nonempty(m.personId) ||
    !nonempty(m.signInId) ||
    !nonempty(m.credential)
  ) {
    return undefined
  }
  return {
    attempt: m.attempt,
    instanceId: m.instanceId,
    scope: m.scope,
    personId: m.personId,
    signInId: m.signInId,
    credential: m.credential,
  }
}

/** @public Composition seam, not a renderer API. The current host and
 * eligibility must come from the trusted desktop owner and verified launch.
 * Native adapter runs the read AND checks its identity on the same live
 * connection, not from caller assertions or a cached proof. This is a
 * read-only surface; Control Plane owns side-effect admission separately.
 */
export function createRoamIdentityBinding(
  options: Readonly<{
    keychain: DesktopAuthKeychainPort
    fence: RoamHandoffFence
    currentHost: () => LocalRoamHostBinding | undefined
    /** Re-observe the selected owner, not a renderer-provided listener. */
    refreshHost?: () => Promise<LocalRoamHostBinding | undefined>
    ensureEligible: (scope: Scope) => Promise<void>
    verifyNative: (
      host: LocalRoamHostBinding,
      credential: string,
      signal: AbortSignal
    ) => Promise<NativeRoamPerson | undefined>
  }>
) {
  const { keychain, fence, currentHost, refreshHost, ensureEligible, verifyNative } = options
  const account = ROAM_NATIVE_SIGN_IN_ACCOUNT
  let changing = false
  let epoch = 0
  let uncertainHandoff = false
  const current = (host: LocalRoamHostBinding, signal: AbortSignal, started: number) =>
    !signal.aborted && sameHost(host, currentHost()) && epoch === started
  // A cached selected-host observation does not prove that a supervisor
  // is still serving that instance. In the owner composition, re-observe
  // it at each eligibility boundary and recheck desktop authority afterwards.
  const ownedAndEligible = async (
    host: LocalRoamHostBinding,
    signal: AbortSignal,
    started: number
  ) => {
    await ensureEligible(host.scope)
    if (!current(host, signal, started)) return false
    if (refreshHost) {
      if (!sameHost(host, await refreshHost()) || !current(host, signal, started)) return false
      await ensureEligible(host.scope)
    }
    return current(host, signal, started)
  }
  const settled = async () => {
    await keychain.flushed?.()
  }
  const matchesFence = (kind: 'pending' | 'committed', attempt: string): boolean => {
    const state = fence.read()
    return state?.kind === kind && state.attempt === attempt
  }

  // Bind only through an explicit trusted native sign-in handoff. The token
  // must come from the selected host, never from renderer messages. Explicit
  // re-sign-in replaces an active profile binding; no payer or grant is minted.
  async function bind(credential: string, signal: AbortSignal): Promise<Result<NativeRoamPerson>> {
    if (changing || !nonempty(credential) || signal.aborted) return unavailable
    changing = true
    const started = ++epoch
    let stagedValue: string | undefined
    let attempt: string | undefined
    let accepted = false
    try {
      const host = currentHost()
      if (!validHost(host)) return unavailable
      if (!(await ownedAndEligible(host, signal, started))) return unavailable
      const native = await verifyNative(host, credential, signal)
      if (!validIdentity(native) || !current(host, signal, started)) return unavailable
      if (!(await ownedAndEligible(host, signal, started))) return unavailable
      attempt = randomUUID()
      const value = JSON.stringify({
        attempt,
        instanceId: host.instanceId,
        scope: host.scope,
        personId: native.personId,
        signInId: native.signInId,
        credential,
      } satisfies Mapping)
      await settled()
      if (!current(host, signal, started)) return unavailable
      // Invalidate the old accepted mapping before sending any credential write.
      // A crash or failed cleanup after this point leaves an unadmitted attempt.
      fence.write({ kind: 'pending', attempt })
      if (!matchesFence('pending', attempt) || !current(host, signal, started)) return unavailable
      stagedValue = value
      keychain.set(account, value)
      await settled()
      if (keychain.get(account) !== value || !current(host, signal, started)) return unavailable
      if (!(await ownedAndEligible(host, signal, started))) return unavailable
      await settled()
      if (
        !current(host, signal, started) ||
        keychain.get(account) !== value ||
        !matchesFence('pending', attempt)
      ) {
        return unavailable
      }
      // This synchronous atomic marker replace is the commit point. Do not
      // await cancellation, refresh or another write after committing it.
      fence.write({ kind: 'committed', attempt })
      if (!matchesFence('committed', attempt)) return unavailable
      accepted = true
      uncertainHandoff = false
      return { kind: 'available', value: native }
    } catch {
      return unavailable
    } finally {
      // Retire only our exact abandoned value, never a credential another owner replaced.
      // The pending marker refuses it even when an OS-store cleanup cannot be
      // confirmed and another process reopens the store. If the commit write
      // itself reported failure, retire only our own exact marker as well.
      if (stagedValue !== undefined && !accepted) {
        try {
          if (attempt !== undefined && matchesFence('committed', attempt)) {
            fence.write({ kind: 'pending', attempt })
          }
        } catch {
          uncertainHandoff = true
        }
        try {
          await settled()
          if (keychain.get(account) === stagedValue) {
            keychain.delete(account)
            await settled()
            if (keychain.get(account) === stagedValue) uncertainHandoff = true
          }
        } catch {
          uncertainHandoff = true
        }
      }
      changing = false
    }
  }

  async function read<A>(signal: AbortSignal, nativeRead: NativeRead<A>): Promise<Result<A>> {
    if (changing || uncertainHandoff || signal.aborted) return unavailable
    const started = epoch
    try {
      const host = currentHost()
      if (!validHost(host)) return unavailable
      await settled()
      const raw = keychain.get(account)
      const mapping = parseBinding(raw)
      if (
        !mapping ||
        !matchesFence('committed', mapping.attempt) ||
        mapping.instanceId !== host.instanceId ||
        !sameScope(mapping.scope, host.scope)
      ) {
        return unavailable
      }
      if (
        !(await ownedAndEligible(host, signal, started)) ||
        changing ||
        !matchesFence('committed', mapping.attempt)
      ) {
        return unavailable
      }
      const response = await nativeRead(host, mapping.credential, signal)
      if (
        !response ||
        !validIdentity(response.identity) ||
        response.identity.personId !== mapping.personId ||
        response.identity.signInId !== mapping.signInId ||
        changing ||
        !current(host, signal, started)
      ) {
        return unavailable
      }
      if (!(await ownedAndEligible(host, signal, started))) return unavailable
      await settled()
      if (
        changing ||
        !current(host, signal, started) ||
        keychain.get(account) !== raw ||
        !matchesFence('committed', mapping.attempt)
      ) {
        return unavailable
      }
      return { kind: 'available', value: response.value }
    } catch {
      return unavailable
    }
  }

  // The host owner performs native revocation separately, then removes the
  // local credential. While removal is pending nothing is admitted.
  async function clear(): Promise<boolean> {
    if (changing) return false
    changing = true
    epoch++
    try {
      // Revocation is native and separate; the marker prevents a failed local
      // credential delete from making the old value usable after a reopen.
      fence.write({ kind: 'cleared' })
      if (fence.read()?.kind !== 'cleared') {
        uncertainHandoff = true
        return false
      }
      await settled()
      keychain.delete(account)
      await settled()
      if (keychain.get(account) !== undefined) {
        uncertainHandoff = true
        return false
      }
      uncertainHandoff = false
      return true
    } catch {
      uncertainHandoff = true
      return false
    } finally {
      changing = false
    }
  }
  // The composing desktop owner invalidates in-flight operations on an identity
  // transition, including A-to-B-to-A while the original scope is active again.
  const invalidate = () => {
    epoch++
  }
  return { bind, read, clear, invalidate }
}
