// The Dev Runtime scope authority (M10 #33/#34 consumption).
//
// The scope triple (account, workspace, runtime node) is never accepted from
// the renderer as a global injection. The shell mints a DEVICE-LOCAL identity
// on first boot — a durable guest scope the renderer can only learn by asking
// — so the whole Dev Runtime works signed-out, offline, with no account and
// no prompt: the app is the machine owner's tool first. The app's own window
// may additionally bind a cloud identity over the signed legacy channel
// (`desktop_identity_bind`): the shell verifies the presented desktop session
// credential against the cloud (`GET /api/workspaces` proves liveness and
// workspace membership), proves the runtime node is paired and unrevoked in
// that workspace, and only then persists the binding. The cloud binding
// supersedes the guest scope until sign-out, which always returns to the same
// device-local identity — signing out never strands the surface. Every
// privileged command is checked against the ACTIVE binding (guest or cloud)
// BEFORE capability checks and dispatch; node eligibility is re-proven
// against the cloud only for the cloud binding (the device-local node is the
// shell's own machine, where the shell is the eligibility authority), and a
// re-bind, unbind, session expiry, or workspace switch drops every channel
// created under the superseded scope.
//
// The session credential itself stays in the client's sealed session vault
// (`desktop_user_session_save`, same sealing scheme as the transitional
// command surface); this module reads it only to re-verify eligibility.
//
// Device workspace scope (ADR 0011): the trusted window may also SELECT the
// Dev scope for a cloud workspace (`desktop_identity_select_workspace`). The
// shell proves membership with the presented desktop session or guest
// temporary credential (`GET /api/workspaces`), then activates
// `{ local accountId, cloud workspaceId, local runtimeNodeId }`, so every
// cloud workspace owns its own Dev partition. Verified memberships are cached
// per credential digest for `IDENTITY_LIMITS.membershipCacheTtlMs`, which is
// the only way a selection succeeds while the cloud is unreachable. A paired
// cloud binding takes precedence over any device selection.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { DevAuthorityError } from '../authority'
import { cloudFetch } from '../../cloud-fetch'
import { createDurableJsonStore } from '../host-store'
import { authorityStoreFile } from '../project-session/store-file'
import { ChannelRejection } from './rejection'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

export type Scope = Readonly<{
  accountId: string
  workspaceId: string
  runtimeNodeId: string
}>

export type DesktopSessionCredential = Readonly<{
  credential: string
  sessionId: string
  expiresAt: string
}>

/**
 * Reads the signed-in desktop session from the canonical Keychain-backed auth
 * store (`createDesktopSessionLoader` in desktop-auth-store.ts). `null` means
 * authoritatively signed out, which leaves the app in local mode; a Keychain
 * failure throws, and every consumer fails closed on it instead of reading it
 * as signed out.
 */
export type DesktopSessionLoader = () => DesktopSessionCredential | null

/** The identity limits registry (docs/specs/dev-runtime.md, "Consolidated
 *  limits registry"). An implementation may tighten a value; relaxing one
 *  requires a spec change. */
export const IDENTITY_LIMITS = {
  /** A verified workspace membership admits offline selection for 24 hours. */
  membershipCacheTtlMs: 24 * 60 * 60 * 1_000,
  /** At most 256 cached memberships; the oldest verification is dropped first. */
  maxCachedMemberships: 256,
} as const

/** The credential that proves workspace membership for a device scope: the
 *  signed-in desktop session or the guest's temporary workspace credential. */
export type WorkspaceMembershipCredential =
  | Readonly<{ kind: 'desktop'; session: DesktopSessionCredential }>
  | Readonly<{ kind: 'temporary'; credential: string }>

/** What the verifier presents to the cloud workspace listing. */
export type MembershipProof =
  | Readonly<{ session: DesktopSessionCredential; temporaryCredential?: undefined }>
  | Readonly<{ temporaryCredential: string; session?: undefined }>

type DesktopIdentityKind = 'guest' | 'device' | 'cloud'

type DeviceWorkspaceSelection = Readonly<{
  scope: Scope
  kind: DesktopIdentityKind
}>

export type CloudWorkspaceEntry = Readonly<{ id: string; name?: string; personal?: true }>

export type DesktopIdentityVerifier = Readonly<{
  /** Owner-only deletion receipt, independent of membership after deletion. */
  workspaceDeletionState?(input: {
    credential: WorkspaceMembershipCredential
    workspaceId: string
  }): Promise<'active' | 'cleanup_pending' | 'deleted'>
  /**
   * Proves the credential is live and returns the workspace ids it belongs
   * to. A refused credential throws; the shell never binds on a guess.
   */
  verifySession(input: MembershipProof): Promise<readonly string[]>
  /** The same listing with each workspace's name, for an operator choosing one (adea CLI). */
  listWorkspaces?(input: MembershipProof): Promise<readonly CloudWorkspaceEntry[]>
  /**
   * Proves the runtime node is paired (not revoked) with a verified signing
   * key in the workspace. Revoked or unknown nodes throw.
   */
  verifyNodeEligibility(input: {
    session: DesktopSessionCredential
    workspaceId: string
    runtimeNodeId: string
  }): Promise<void>
}>

type BindingRecord = Readonly<{
  scope: Scope
  sessionId: string
  verifiedAt: string
  sessionExpiresAt: string
}>

/** The device-local identity: minted once per data directory, never rotated
 *  and never deleted, so projects, sessions, and history keyed to it survive
 *  every restart and every sign-in/sign-out cycle. */
type LocalIdentityRecord = Readonly<{
  scope: Scope
  createdAt: string
}>

/** One verified membership: the credential digest (never the credential)
 *  that proved it, the cloud workspace, and when the proof lapses. */
type MembershipRecord = Readonly<{
  principal: string
  workspaceId: string
  /** The account server named it the personal workspace of the account that is signed in. */
  personal?: true
  verifiedAt: string
  expiresAt: string
}>

/** The persisted device selection. It is active only while the membership
 *  that admitted it is cached and unexpired for the same principal. */
type DeviceSelectionRecord = Readonly<{
  principal: string
  workspaceId: string
  selectedAt: string
}>

type ActiveIdentity =
  | Readonly<{ kind: 'guest'; scope: Scope }>
  | Readonly<{ kind: 'device'; scope: Scope; selection: DeviceSelectionRecord }>
  | Readonly<{ kind: 'cloud'; scope: Scope; binding: BindingRecord }>

function activeIdentityOf(
  localScope: Scope,
  binding: BindingRecord | undefined,
  selection: DeviceSelectionRecord | undefined
): ActiveIdentity {
  // Precedence: a paired cloud binding, then a verified device selection,
  // then the device-local guest identity.
  if (binding) return { kind: 'cloud', scope: binding.scope, binding }
  if (selection) {
    return {
      kind: 'device',
      scope: {
        accountId: localScope.accountId,
        workspaceId: selection.workspaceId,
        runtimeNodeId: localScope.runtimeNodeId,
      },
      selection,
    }
  }
  return { kind: 'guest', scope: localScope }
}

export type DesktopIdentityAuthority = Readonly<{
  /** The active scope: the cloud binding when present, the device-local
   *  identity otherwise. Always defined — a signed-out shell still owns a
   *  scope. */
  currentScope(): Scope
  /** Which binding is active: the device-local guest identity, a
   *  membership-verified device workspace scope, or a paired cloud binding.
   *  UI surfaces read this to keep sign-in an optional upgrade, never a
   *  gate. */
  identityKind(): DesktopIdentityKind
  /**
   * Whether the active workspace is the signed-in person's own personal one, by the account
   * server's word and not a window's. False for every other workspace, for a word that is missing
   * or has lapsed, and once nobody is signed in.
   */
  personalWorkspace(): boolean
  /**
   * Whether the active workspace is one the signed-in person is a member of, and not their personal
   * one. Not the opposite of the above: for a missing or lapsed word both are false.
   */
  sharedWorkspace(): boolean
  /** The id of the signed-in person's personal workspace, also while another one is active. */
  personalWorkspaceId(): string | undefined
  /** The scope this computer works in while nobody is signed in. */
  signedOutScope(): Scope
  /**
   * Asks the account server about the active device workspace again with the saved sign-in, when
   * its membership lapses within `withinMs` or already has. The active scope never changes. An
   * answer of no removes the membership at once; no answer leaves it as it was, so offline it
   * still lapses. Never throws.
   */
  renewMembership(withinMs: number): Promise<void>
  /**
   * The gate's admission check. Synchronous and total: it must run before
   * capability derivation and dispatch, and it fails closed on a mismatch
   * with the active binding — a renderer-asserted scope never matches.
   */
  assertCommandScope(scope: Scope): void
  /** Synchronous local-only eligibility fence. Paired cloud bindings are never admitted. */
  assertLocalNodeEligible(): void
  /**
   * Re-proves runtime-node eligibility when the active binding is the cloud
   * one. Called by the gate for every privileged operation; a stale cache
   * beyond the TTL fails closed when the cloud cannot be reached. The
   * device-local identity needs no re-proof: the shell is the eligibility
   * authority over its own machine.
   */
  ensureNodeEligible(): Promise<void>
  /**
   * Verifies and persists the cloud binding from the authenticated window's
   * bind request, superseding the device-local identity. Rotating to a
   * different scope (or an explicit unbind) notifies listeners so every
   * channel created under the old scope is revoked.
   */
  bind(input: { session: DesktopSessionCredential; claimed: Scope }): Promise<Scope>
  /** Clears the cloud binding (sign-out / session revocation) and notifies;
   *  the active identity returns to the device selection or the device-local
   *  scope. */
  unbind(reason: string): void
  /** Retire an explicitly deleted workspace, including offline memberships. */
  forgetWorkspace(workspaceId: string): void
  /**
   * Selects the device workspace scope for a cloud workspace the presented
   * credential is a verified member of. Online, the cloud listing is
   * authoritative and refreshes the membership cache; when the cloud is
   * unreachable only an unexpired cached membership for the same credential
   * admits the selection. Refusals are typed and fail closed: the active
   * scope is unchanged. An effective scope change notifies listeners so
   * every channel minted under the previous scope is revoked.
   */
  selectWorkspace(input: {
    workspaceId: string
    credential: WorkspaceMembershipCredential
  }): Promise<DeviceWorkspaceSelection>
  /**
   * Returns to the device-local identity by dropping the device workspace
   * selection (a paired cloud binding is untouched and still wins). This is the
   * local-first fallback for a workspace the cloud cannot vouch for right now
   * (unreachable, or the guest credential was reset): the machine's own projects,
   * terminals and source control stay available with no account and no cloud.
   * An effective scope change notifies listeners like any other selection.
   */
  useDeviceLocal(): DeviceWorkspaceSelection
  /** Returns the unsubscribe: a composition that is replaced must not keep listening. */
  onBindingChanged(listener: (reason: 'bound' | 'unbound' | 'selected') => void): () => void
}>

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function assertUuidField(value: unknown, what: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new ChannelRejection('invalid_state', `${what} is not a canonical id`, 400)
  }
  return value
}

function assertSessionCredential(value: unknown): DesktopSessionCredential {
  const session = value as Partial<DesktopSessionCredential> | undefined
  if (
    !session ||
    typeof session.credential !== 'string' ||
    session.credential.length < 32 ||
    typeof session.sessionId !== 'string' ||
    session.sessionId.length < 16 ||
    typeof session.expiresAt !== 'string' ||
    Number.isNaN(Date.parse(session.expiresAt))
  ) {
    throw new ChannelRejection('invalid_state', 'desktop session credential is malformed', 400)
  }
  return session as DesktopSessionCredential
}

/** The guest credential shape the cloud mints (`adea_tmp_` + 32 random
 *  bytes, base64url). Anything else is refused before any network call. */
const TEMPORARY_CREDENTIAL_PATTERN = /^adea_tmp_[A-Za-z0-9_-]{43}$/

function assertMembershipCredential(value: unknown): {
  proof: MembershipProof
  principal: string
  sessionExpiresAt?: string
} {
  const candidate = value as { kind?: unknown; session?: unknown; credential?: unknown } | undefined
  if (candidate?.kind === 'desktop') {
    const session = assertSessionCredential(candidate.session)
    return {
      proof: { session },
      principal: credentialDigest('desktop', session.credential),
      sessionExpiresAt: session.expiresAt,
    }
  }
  if (
    candidate?.kind === 'temporary' &&
    typeof candidate.credential === 'string' &&
    TEMPORARY_CREDENTIAL_PATTERN.test(candidate.credential)
  ) {
    return {
      proof: { temporaryCredential: candidate.credential },
      principal: credentialDigest('temporary', candidate.credential),
    }
  }
  throw new ChannelRejection('invalid_state', 'workspace membership credential is malformed', 400)
}

/** Memberships are keyed by a digest of the credential itself, so an offline
 *  selection requires possession of the credential that verified it — a
 *  public session id or a different (signed-out, rotated) credential never
 *  matches. The credential is never persisted. */
function credentialDigest(kind: 'desktop' | 'temporary', credential: string): string {
  return createHash('sha256')
    .update(`adea-membership:v1\u001f${kind}\u001f${credential}`)
    .digest('hex')
}

/** Cloud failures that mean "could not ask", not "asked and refused": only
 *  these fall back to the membership cache. */
function isUnreachable(error: unknown): boolean {
  if (!(error instanceof ChannelRejection)) return true
  return error.code === 'runtime_node_unavailable' || error.code === 'unavailable'
}

/**
 * The production verifier: the same-origin desktop lane the shell already
 * proxies to. `GET /api/workspaces` authorizes with `Authorization: Desktop
 * <credential>`; a 200 proves the session is live and the body lists the
 * workspaces the session's user is a member of. The runtime-nodes listing is
 * the M10 read model: the node must appear with paired state.
 */
export function createCloudIdentityVerifier(options: {
  cloudOrigin: string
  shellOrigin: string
  fetchImpl?: typeof fetch
}): DesktopIdentityVerifier {
  const doFetch = cloudFetch(options.fetchImpl)
  const unreachable = () =>
    new ChannelRejection(
      'runtime_node_unavailable',
      'the identity authority is unreachable',
      503,
      true
    )
  async function cloudJson(path: string, proof: MembershipProof): Promise<unknown> {
    // A desktop session authorizes as `Desktop <credential>` with its session
    // id; a guest presents its temporary workspace credential, which the
    // cloud resolves without minting a new guest session on this route.
    const authorization: Record<string, string> = proof.session
      ? {
          authorization: `Desktop ${proof.session.credential}`,
          'x-adea-desktop-session': proof.session.sessionId,
        }
      : { authorization: `Temporary ${proof.temporaryCredential}` }
    let response: Response
    try {
      response = await doFetch(`${options.cloudOrigin}${path}`, {
        headers: {
          accept: 'application/json',
          'x-adea-client': 'desktop',
          // The cloud's desktop lane trusts exactly the shell origin; the
          // proxy presents the same value for client-forwarded traffic.
          origin: options.shellOrigin,
          ...authorization,
        },
      })
    } catch {
      throw unreachable()
    }
    // Adea answers in JSON. A web page comes from the network in between (a hotel's or an office's
    // sign-in page) and says nothing about the credential.
    if (/html/i.test(response.headers.get('content-type') ?? '')) throw unreachable()
    if (!response.ok) {
      throw new ChannelRejection(
        response.status === 401 || response.status === 403 ? 'unauthenticated' : 'unavailable',
        'the desktop session was refused by the identity authority',
        401
      )
    }
    try {
      return await response.json()
    } catch {
      throw new ChannelRejection('corrupt_state', 'identity authority response was not JSON', 502)
    }
  }
  async function listWorkspaces(proof: MembershipProof): Promise<readonly CloudWorkspaceEntry[]> {
    const body = await cloudJson('/api/workspaces', proof)
    if (!Array.isArray(body)) {
      throw new ChannelRejection('corrupt_state', 'workspace listing was malformed', 502)
    }
    return body.flatMap((entry) => {
      const { id, name, isPersonal } = (entry ?? {}) as {
        id?: unknown
        name?: unknown
        isPersonal?: unknown
      }
      if (typeof id !== 'string') return []
      return [
        {
          id,
          ...(typeof name === 'string' ? { name } : {}),
          ...(isPersonal === true ? { personal: true as const } : {}),
        },
      ]
    })
  }
  return {
    async workspaceDeletionState(input) {
      const { proof } = assertMembershipCredential(input.credential)
      const id = assertUuidField(input.workspaceId, 'workspace id')
      const body = (await cloudJson(`/api/workspaces/${id}/delete`, proof)) as {
        workspaceId?: unknown
        state?: unknown
      }
      if (
        body?.workspaceId !== id ||
        (body.state !== 'active' && body.state !== 'cleanup_pending' && body.state !== 'deleted')
      )
        throw new ChannelRejection('corrupt_state', 'workspace deletion receipt was malformed', 502)
      return body.state
    },
    async verifySession(input) {
      return (await listWorkspaces(input)).map((entry) => entry.id)
    },
    listWorkspaces,
    async verifyNodeEligibility(input) {
      const body = await cloudJson(`/api/v1/workspaces/${input.workspaceId}/runtime-nodes`, {
        session: input.session,
      })
      const nodes = Array.isArray(body) ? body : (body as { items?: unknown[] })?.items
      const node = Array.isArray(nodes)
        ? (nodes as Array<{ id?: unknown; pairingState?: unknown }>).find(
            (entry) => entry?.id === input.runtimeNodeId
          )
        : undefined
      if (!node || node.pairingState !== 'paired') {
        throw new ChannelRejection(
          'runtime_node_revoked',
          'the runtime node is not eligible for privileged operations',
          403
        )
      }
    },
  }
}

/** The scope of a stored record, when all three of its ids are there and valid. */
function scopeOf(record: unknown): Scope | undefined {
  const scope = (record as { scope?: Partial<Scope> } | null | undefined)?.scope
  try {
    return {
      accountId: assertUuidField(scope?.accountId, 'account id'),
      workspaceId: assertUuidField(scope?.workspaceId, 'workspace id'),
      runtimeNodeId: assertUuidField(scope?.runtimeNodeId, 'runtime node id'),
    }
  } catch {
    return undefined
  }
}

function scopeSavedByNewerApp(file: string): Scope | undefined {
  try {
    return scopeOf((JSON.parse(readFileSync(file, 'utf8')) as { records?: unknown[] }).records?.[0])
  } catch {
    return undefined
  }
}

/**
 * The scope still readable in a damaged `local.json` (or in a copy an earlier start kept aside).
 * One changed character would name another identity, so the ids count only when this device has a
 * project store of exactly that scope: its file is named by the digest of all three.
 */
function scopeLeftInDamagedFile(dataDir: string, file: string): Scope | undefined {
  let names: string[]
  try {
    names = readdirSync(dirname(file)).filter((name) =>
      name.startsWith(`${basename(file)}.corrupt-`)
    )
  } catch {
    return undefined
  }
  for (const name of [basename(file), ...names.toSorted().toReversed()]) {
    let text: string
    try {
      text = readFileSync(join(dirname(file), name), 'utf8')
    } catch {
      continue
    }
    const id = (field: string) => new RegExp(`"${field}":"([0-9a-f-]{36})"`).exec(text)?.[1]
    const scope = scopeOf({
      scope: {
        accountId: id('accountId'),
        workspaceId: id('workspaceId'),
        runtimeNodeId: id('runtimeNodeId'),
      },
    })
    if (scope && existsSync(authorityStoreFile(dataDir, scope))) return scope
  }
  return undefined
}

/**
 * Loads — or mints once and persists — the device-local identity. The file is
 * owner-only durable state under the shell's data directory; the renderer has
 * no path to write or choose it, which is what keeps "the renderer never
 * self-asserts a scope" true with no account in the picture.
 *
 * Every project made on this device is kept under this identity, so a new one would hide them all.
 * A second copy (`local-copy.json`) brings it back when the file is damaged or gone.
 */
function loadOrCreateLocalIdentity(dataDir: string, now?: () => number): Scope {
  const file = join(dataDir, 'dev-runtime', 'identity', 'local.json')
  const store = createDurableJsonStore<LocalIdentityRecord>({
    file,
    schemaVersion: 1,
    label: 'device-local identity',
  })
  const copyStore = createDurableJsonStore<LocalIdentityRecord>({
    file: join(dataDir, 'dev-runtime', 'identity', 'local-copy.json'),
    schemaVersion: 1,
    label: 'device-local identity copy',
  })
  const readCopy = (): LocalIdentityRecord | undefined => {
    try {
      const record = copyStore.load().records[0]
      return scopeOf(record) ? record : undefined
    } catch {
      return undefined
    }
  }
  /** The identity is in use either way; a save that fails is made again at the next start. */
  const keep = (target: typeof store, record: LocalIdentityRecord) => {
    try {
      target.save([record])
    } catch (error) {
      console.error('[dev-runtime] the device identity could not be saved', error)
    }
  }
  let existing: LocalIdentityRecord | undefined
  let damaged = false
  try {
    existing = store.load().records[0]
    if (existing && !scopeOf(existing)) {
      renameSync(file, `${file}.corrupt-${Date.now()}`)
      existing = undefined
    }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'unsupported_version') {
      // A newer app's file is used as long as it still names the scope, and is never written over.
      const scope = scopeSavedByNewerApp(file) ?? readCopy()?.scope
      if (!scope) throw error
      return scope
    }
    // A file that cannot be read may be whole.
    if (code !== 'corrupt_state') throw error
    damaged = true
  }
  const copy = readCopy()
  if (existing) {
    if (!copy || !sameScope(copy.scope, existing.scope)) keep(copyStore, existing)
    return existing.scope
  }
  const createdAt = new Date((now ?? (() => Date.now()))()).toISOString()
  const left = copy ? undefined : scopeLeftInDamagedFile(dataDir, file)
  const recovered = copy ?? (left && { scope: left, createdAt })
  if (recovered) {
    keep(store, recovered)
    if (!copy) keep(copyStore, recovered)
    return recovered.scope
  }
  // Nothing says which identity it was. The damaged file is kept, and nothing sealed for the old
  // identity opens under the new one.
  if (damaged) console.error('[dev-runtime] the device identity is damaged; a new one is made')
  const record: LocalIdentityRecord = {
    scope: {
      accountId: randomUUID(),
      workspaceId: randomUUID(),
      runtimeNodeId: randomUUID(),
    },
    createdAt,
  }
  store.save([record])
  keep(copyStore, record)
  return record.scope
}

export function createDesktopIdentityAuthority(options: {
  dataDir: string
  verifier: DesktopIdentityVerifier
  /** The signed-in session eligibility is re-proven with (see DesktopSessionLoader). */
  readSession: DesktopSessionLoader
  /** Whether signed-out work waits for this account (`carry-over.ts`): selecting its workspace
   *  again then composes the host again, which carries it over. */
  carryWaits?: (guest: Scope) => boolean
  now?: () => number
}): DesktopIdentityAuthority {
  if (!options.verifier) {
    throw new Error('the desktop identity authority requires a verifier')
  }
  const now = options.now ?? (() => Date.now())
  const localScope = loadOrCreateLocalIdentity(options.dataDir, now)
  let selectionGeneration = 0
  /** The sign-in and workspace that a renewal was refused for: not asked again until a selection. */
  let denied: string | undefined
  function assertCurrentSelection(request: number) {
    if (request !== selectionGeneration)
      throw new ChannelRejection(
        'identity_mismatch',
        'a newer workspace selection superseded this request',
        409
      )
  }
  const store = createDurableJsonStore<BindingRecord>({
    file: join(options.dataDir, 'dev-runtime', 'identity', 'binding.json'),
    schemaVersion: 1,
    label: 'desktop identity binding',
    onNewer: 'replace',
  })
  const membershipStore = createDurableJsonStore<MembershipRecord>({
    file: join(options.dataDir, 'dev-runtime', 'identity', 'memberships.json'),
    schemaVersion: 1,
    label: 'workspace membership cache',
    onNewer: 'replace',
  })
  const selectionStore = createDurableJsonStore<DeviceSelectionRecord>({
    file: join(options.dataDir, 'dev-runtime', 'identity', 'device-scope.json'),
    schemaVersion: 1,
    label: 'device workspace scope',
    onNewer: 'replace',
  })
  // A damaged one was set aside by its load. Each only remembers what the next selection proves
  // again, so the shell starts without it instead of not starting.
  for (const remembered of [store, membershipStore, selectionStore])
    try {
      remembered.load()
    } catch (error) {
      if (!(error instanceof DevAuthorityError)) throw error
    }
  const listeners = new Set<(reason: 'bound' | 'unbound' | 'selected') => void>()

  function loadBinding(): BindingRecord | undefined {
    const record = store.load().records[0]
    if (!record) return undefined
    if (Date.parse(record.sessionExpiresAt) <= now()) return undefined
    return record
  }

  function persistBinding(record: BindingRecord | undefined): void {
    store.save(record ? [record] : [])
  }

  function liveMemberships(): MembershipRecord[] {
    const at = now()
    return membershipStore.load().records.filter((record) => Date.parse(record.expiresAt) > at)
  }

  function cachedMembership(principal: string, workspaceId: string): MembershipRecord | undefined {
    return liveMemberships().find(
      (record) => record.principal === principal && record.workspaceId === workspaceId
    )
  }

  /** Only an account has a personal workspace; a temporary credential's is never marked so. */
  async function verifiedWorkspaces(
    proof: MembershipProof
  ): Promise<readonly CloudWorkspaceEntry[]> {
    const { verifier } = options
    if (proof.session && verifier.listWorkspaces) return verifier.listWorkspaces(proof)
    return (await verifier.verifySession(proof)).map((id) => ({ id }))
  }

  /** The cloud listing is authoritative for its principal: it replaces every
   *  cached membership of that credential, so a removed membership stops
   *  admitting offline selection at the next online check. */
  function recordMemberships(principal: string, entries: readonly CloudWorkspaceEntry[]): void {
    const at = now()
    const verifiedAt = new Date(at).toISOString()
    const expiresAt = new Date(at + IDENTITY_LIMITS.membershipCacheTtlMs).toISOString()
    const fresh = [...new Map(entries.map((entry) => [entry.id, entry])).values()]
      .filter(({ id }) => UUID_PATTERN.test(id))
      .map(({ id, personal }) => ({
        principal,
        workspaceId: id,
        ...(personal ? { personal } : {}),
        verifiedAt,
        expiresAt,
      }))
    const others = liveMemberships().filter((record) => record.principal !== principal)
    const merged = [...others, ...fresh]
      .toSorted((left, right) => Date.parse(right.verifiedAt) - Date.parse(left.verifiedAt))
      .slice(0, IDENTITY_LIMITS.maxCachedMemberships)
    membershipStore.save(merged)
  }

  function forgetPrincipal(principal: string): void {
    membershipStore.save(liveMemberships().filter((record) => record.principal !== principal))
  }

  /** The persisted device selection. It stays the active scope even after its
   *  admitting membership lapses — the composed host and the gate must keep
   *  agreeing on one scope — and `ensureNodeEligible` then fails every
   *  command closed until a fresh selection re-proves membership. */
  function loadSelection(): DeviceSelectionRecord | undefined {
    return selectionStore.load().records[0]
  }

  function activeIdentity(): ActiveIdentity {
    return activeIdentityOf(localScope, loadBinding(), loadSelection())
  }

  function assertLocalNodeEligible(): void {
    const active = activeIdentity()
    if (active.kind === 'guest') return
    if (active.kind === 'cloud')
      throw new ChannelRejection(
        'workspace_unavailable',
        'a paired binding requires cloud eligibility',
        503
      )
    if (!cachedMembership(active.selection.principal, active.selection.workspaceId))
      throw new ChannelRejection(
        'workspace_unavailable',
        'the device workspace membership has lapsed and must be re-verified',
        503,
        true
      )
  }

  /** Whether the active workspace is the person's personal one, or one of their others. */
  function memberOf(personal: boolean): boolean {
    const active = activeIdentity()
    if (active.kind !== 'device') return false
    const { principal, workspaceId } = active.selection
    const membership = cachedMembership(principal, workspaceId)
    if (!membership || (membership.personal === true) !== personal) return false
    try {
      return Boolean(options.readSession())
    } catch {
      // A store that can't be read now, as while a renewed sign-in is being saved, says nothing
      // about a sign-out. The membership above still ends the right by itself.
      return true
    }
  }

  function notify(reason: 'bound' | 'unbound' | 'selected'): void {
    for (const listener of listeners) listener(reason)
  }

  function sessionForRecheck(): DesktopSessionCredential | null {
    // The credential lives in the Keychain-backed auth store; if the client
    // signed out or cleared it, eligibility can no longer be re-proven. A
    // Keychain failure refuses the command rather than reading as signed out.
    try {
      return options.readSession()
    } catch {
      throw new ChannelRejection(
        'runtime_node_unavailable',
        'the credential store is unavailable, so runtime-node eligibility cannot be re-proven',
        503,
        true
      )
    }
  }

  return {
    forgetWorkspace(workspaceId) {
      assertUuidField(workspaceId, 'workspace id')
      membershipStore.save(
        membershipStore.load().records.filter((entry) => entry.workspaceId !== workspaceId)
      )
      let changed = false
      if (loadBinding()?.scope.workspaceId === workspaceId) {
        persistBinding(undefined)
        changed = true
      }
      if (loadSelection()?.workspaceId === workspaceId) {
        selectionStore.save([])
        changed = true
      }
      if (changed) notify('selected')
    },
    currentScope() {
      return activeIdentity().scope
    },
    identityKind() {
      return activeIdentity().kind
    },
    personalWorkspace: () => memberOf(true),
    sharedWorkspace: () => memberOf(false),
    personalWorkspaceId() {
      const active = activeIdentity()
      if (active.kind !== 'device') return undefined
      const { principal } = active.selection
      return liveMemberships().find((each) => each.principal === principal && each.personal)
        ?.workspaceId
    },
    signedOutScope: () => localScope,
    async renewMembership(withinMs) {
      const active = activeIdentity()
      if (active.kind !== 'device') return
      const { principal, workspaceId } = active.selection
      const known = cachedMembership(principal, workspaceId)
      if (known && Date.parse(known.expiresAt) - now() > withinMs) return
      const saved = () => {
        try {
          return options.readSession() ?? undefined
        } catch {
          return undefined
        }
      }
      const session = saved()
      if (!session) return
      const renewing = credentialDigest('desktop', session.credential)
      if (denied === `${renewing}\n${workspaceId}`) return
      const request = selectionGeneration
      // A selection, a sign-out or a rotated credential since then makes the answer count for nothing.
      const current = () =>
        request === selectionGeneration &&
        loadSelection()?.workspaceId === workspaceId &&
        saved()?.credential === session.credential
      try {
        const workspaces = await verifiedWorkspaces({ session })
        if (!current()) return
        recordMemberships(renewing, workspaces)
      } catch (error) {
        const refused = error instanceof ChannelRejection && error.code === 'unauthenticated'
        if (!refused || !current()) return
        forgetPrincipal(renewing)
      }
      // The credential may have been rotated since the selection; what it proved then ends here.
      if (principal !== renewing) forgetPrincipal(principal)
      if (cachedMembership(renewing, workspaceId))
        selectionStore.save([{ ...active.selection, principal: renewing }])
      else denied = `${renewing}\n${workspaceId}`
    },
    assertCommandScope(scope) {
      const active = activeIdentity().scope
      if (!sameScope(active, scope)) {
        throw new ChannelRejection(
          'channel_unauthorized',
          'command scope does not match the active identity binding',
          403
        )
      }
    },
    assertLocalNodeEligible,
    async ensureNodeEligible() {
      const active = activeIdentity()
      if (active.kind !== 'cloud') {
        assertLocalNodeEligible()
        return
      }
      // Every privileged operation re-proves eligibility: a node revoked at
      // any point fails the next command, not the next bind. There is no
      // TTL cache on purpose — fail closed beats fail fresh.
      const session = sessionForRecheck()
      if (!session || session.sessionId !== active.binding.sessionId) {
        throw new ChannelRejection(
          'runtime_node_unavailable',
          'runtime-node eligibility cannot be re-proven without the authenticated session',
          503
        )
      }
      try {
        await options.verifier.verifyNodeEligibility({
          session,
          workspaceId: active.binding.scope.workspaceId,
          runtimeNodeId: active.binding.scope.runtimeNodeId,
        })
      } catch (error) {
        if (error instanceof ChannelRejection) throw error
        throw new ChannelRejection(
          'runtime_node_unavailable',
          'runtime-node eligibility could not be verified',
          503,
          true
        )
      }
    },
    async bind(input) {
      const session = assertSessionCredential(input.session)
      const claimed = {
        accountId: assertUuidField(input.claimed.accountId, 'accountId'),
        workspaceId: assertUuidField(input.claimed.workspaceId, 'workspaceId'),
        runtimeNodeId: assertUuidField(input.claimed.runtimeNodeId, 'runtimeNodeId'),
      }
      if (Date.parse(session.expiresAt) <= now()) {
        throw new ChannelRejection('unauthenticated', 'the desktop session has expired', 401)
      }
      // Authoritative membership: the claimed workspace must be one of the
      // workspaces the verified credential belongs to. A foreign account or
      // workspace can never pass this, whatever the renderer claims.
      const workspaces = await options.verifier.verifySession({ session })
      if (!workspaces.includes(claimed.workspaceId)) {
        throw new ChannelRejection(
          'unauthorized',
          'the authenticated account is not a member of the claimed workspace',
          403
        )
      }
      await options.verifier.verifyNodeEligibility({
        session,
        workspaceId: claimed.workspaceId,
        runtimeNodeId: claimed.runtimeNodeId,
      })
      const binding: BindingRecord = {
        scope: claimed,
        sessionId: session.sessionId,
        verifiedAt: new Date(now()).toISOString(),
        sessionExpiresAt: session.expiresAt,
      }
      const previous = activeIdentity().scope
      persistBinding(binding)
      // Any effective scope change — including the guest-to-cloud upgrade —
      // invalidates channels minted under the previous one.
      if (!sameScope(previous, claimed)) notify('bound')
      return claimed
    },
    unbind(reason) {
      const previous = loadBinding()
      persistBinding(undefined)
      // The device selection (or the device-local identity) takes over;
      // channels minted under the cloud binding are revoked and the next
      // handshake rides that scope. The local identity itself is never
      // rotated or deleted.
      if (previous) notify('unbound')
      void reason
    },
    async selectWorkspace(input) {
      const request = ++selectionGeneration
      const workspaceId = assertUuidField(input.workspaceId, 'workspaceId')
      const credential = assertMembershipCredential(input.credential)
      if (credential.sessionExpiresAt && Date.parse(credential.sessionExpiresAt) <= now()) {
        throw new ChannelRejection('unauthenticated', 'the desktop session has expired', 401)
      }
      try {
        const workspaces = await verifiedWorkspaces(credential.proof)
        assertCurrentSelection(request)
        recordMemberships(credential.principal, workspaces)
      } catch (error) {
        assertCurrentSelection(request)
        if (!isUnreachable(error)) {
          // The cloud answered and refused the credential: its cached
          // memberships no longer prove anything.
          forgetPrincipal(credential.principal)
          throw error
        }
        // Offline: fall through to the cache check below, which admits only a
        // membership this exact credential proved within the TTL.
        if (!cachedMembership(credential.principal, workspaceId)) {
          throw new ChannelRejection(
            'workspace_unavailable',
            'workspace membership cannot be verified while the identity authority is unreachable',
            503,
            true
          )
        }
      }
      if (!cachedMembership(credential.principal, workspaceId)) {
        throw new ChannelRejection(
          'unauthorized',
          'the presented credential is not a member of the selected workspace',
          403
        )
      }
      const binding = loadBinding()
      if (binding && binding.scope.workspaceId !== workspaceId) {
        // The paired cloud binding takes precedence and is left untouched; a
        // device selection for another workspace would be silently shadowed,
        // so it is refused instead.
        throw new ChannelRejection(
          'identity_mismatch',
          'a paired runtime-node binding is active for another workspace',
          409
        )
      }
      denied = undefined
      const previous = activeIdentity().scope
      selectionStore.save([
        {
          principal: credential.principal,
          workspaceId,
          selectedAt: new Date(now()).toISOString(),
        },
      ])
      const next = activeIdentity()
      // An effective scope change drops every channel minted under the
      // previous scope; re-selecting the active workspace is a no-op, unless signed-out work waits.
      if (
        !sameScope(previous, next.scope) ||
        (next.kind === 'device' && options.carryWaits?.(localScope))
      )
        notify('selected')
      return { scope: next.scope, kind: next.kind }
    },
    useDeviceLocal() {
      selectionGeneration += 1
      const previous = activeIdentity().scope
      if (loadSelection()) selectionStore.save([])
      const next = activeIdentity()
      if (!sameScope(previous, next.scope)) notify('selected')
      return { scope: next.scope, kind: next.kind }
    },
    onBindingChanged(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
