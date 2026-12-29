import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { SelfRelaySessionService } from './platform'
import { ACCOUNT_PEER_PREFIX, type AccountPeerLink } from './account-peer-link'
import { groupLeadContextSource } from './group-lead-context-source'
import type { SyncedLibrary } from '@adea-ai/api-client/synced-library'
import type { RelayMachine, RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import type {
  createRelaySession,
  RelaySessionApprovalState,
} from '@adea-ai/api-client/relay-session'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

/** This session is not approved, or was removed: carries its code, so a refused send can say so. */
const sessionNotApproved = () =>
  Object.assign(new Error('RELAY_SESSION_NOT_APPROVED'), { code: 'RELAY_SESSION_NOT_APPROVED' })

export type MachineRelaySession = ReturnType<typeof createRelaySession>
type AuthorizedSenderKeyring = Extract<RelaySessionApprovalState, { state: 'approved' }>['keyring']

/**
 * This browser's end of the device relay for one workspace. The relay modules load on first use,
 * so the encryption code stays out of the main bundle.
 */
export async function machineRelaySession(
  client: AgentHqApiClient,
  workspaceId: string
): Promise<MachineRelaySession> {
  const { createRelaySession, indexedDbRelaySessionStore } =
    await import('@adea-ai/api-client/relay-session')
  return createRelaySession({
    request: (path, init) => client.relayJson(path, init),
    workspaceId,
    store: indexedDbRelaySessionStore(workspaceId),
  })
}

/**
 * Tells the desktop which session key is this window's, so its commands to the computer it runs on
 * are not taken for another browser's. A desktop that does not answer leaves the window as any other
 * session: the person is asked.
 */
export async function registerOwnSession(input: {
  client: AgentHqApiClient
  workspaceId: string
  service: SelfRelaySessionService
  session?: MachineRelaySession
}): Promise<void> {
  try {
    const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
    await input.service.register((await session.identity()).fingerprint)
  } catch {}
}

/**
 * The desktop app's own session: on a machine that manages the workspace the window and the
 * approver are one app, so the window registers its key with the desktop, asks for approval, and
 * pins the workspace key only when it is the one the desktop says it is. Resolves true once
 * approved; false when this desktop does not manage the workspace or the approval did not arrive
 * in time (the caller tries again on its next connect). Nothing here asks the person.
 */
export async function approveOwnRelaySession(input: {
  client: AgentHqApiClient
  workspaceId: string
  service: SelfRelaySessionService
  session?: MachineRelaySession
  /** Waits between checks; replaced in tests. */
  wait?: (ms: number) => Promise<void>
  attempts?: number
  /** False once the surface that asked is gone: the wait for the approval then ends. */
  current?: () => boolean
}): Promise<boolean> {
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  if (await session.pinned()) {
    const state = (await session.approval()).state
    if (state === 'approved') {
      // The app forgets its window's key when it closes, so an approved window names it again.
      await registerOwnSession({ ...input, session })
      return true
    }
    // Pinned, but this window's key is not in the newest keyring (the machine paired again, or an
    // earlier request lapsed): ask again below instead of staying unapproved for good.
    if (state !== 'pending') return false
  }
  const { fingerprint } = await session.identity()
  await input.service.register(fingerprint)
  if ((await session.approval()).state === 'pending')
    await session.requestApproval('This desktop app')
  const wait = input.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  for (let attempt = 0; attempt < (input.attempts ?? 30); attempt += 1) {
    const state = await session.approval()
    if (state.state === 'approved') return true
    if (state.state === 'confirm_primary') {
      const { primaryFingerprint } = await input.service.register(fingerprint)
      // Only the workspace key the desktop this window runs on vouches for is ever pinned.
      if (primaryFingerprint === null) {
        await wait(2_000)
        if (input.current?.() === false) return false
        continue
      }
      if (primaryFingerprint !== state.primaryFingerprint) return false
      await session.trustPrimary(state.keyring)
      return (await session.approval()).state === 'approved'
    }
    if (state.state !== 'pending') return false
    await wait(2_000)
    if (input.current?.() === false) return false
  }
  return false
}

/**
 * What the person sees about this browser's relay approval, in plain words. While the state is
 * still unknown there is no copy: the panel shows a spinner instead of loading text.
 */
export function relayApprovalCopy(
  state: RelaySessionApprovalState['state'] | 'read_only' | 'own_machines' | 'unknown'
): string | undefined {
  switch (state) {
    case 'approved':
      return 'This browser can run Octy on your machines.'
    case 'read_only':
      return 'This browser opens your conversations.'
    case 'own_machines':
      return 'This browser can ask Agents in groups, on your own computers.'
    case 'confirm_primary':
      return 'Approved. Check the code matches, then confirm.'
    case 'revoked':
      return 'This browser was removed. Ask again.'
    case 'pending':
      return 'Approve this browser on another of your machines.'
    default:
      return undefined
  }
}

/**
 * The workspace's machines as this browser sees them: each paired machine, its approval in the
 * keyring the browser trusts, and whether the relay sees it online. Presence that cannot be read
 * leaves every machine offline, never online.
 */
async function loadMachines(input: {
  client: AgentHqApiClient
  workspaceId: string
  keyring: AuthorizedSenderKeyring
}): Promise<RelayMachine[]> {
  return (await loadMachinesBatch(input))?.machines ?? loadMachinesApart(input)
}

/**
 * The machines and the Octy host from the picker's one request, which costs the database half of
 * what the separate routes do. Null where the server or this member has no such answer: the caller
 * then reads the routes one by one, which refuse as they always did.
 */
async function loadMachinesBatch(input: {
  client: AgentHqApiClient
  workspaceId: string
  keyring: AuthorizedSenderKeyring
}) {
  const batch = await input.client.readRelayMachines?.(input.workspaceId).catch(() => null)
  if (!batch?.nodes) return null
  const { relayMachinesRead } = await import('@adea-ai/api-client/relay-machines')
  return relayMachinesRead({ ...batch, nodes: batch.nodes }, input.keyring)
}

async function loadMachinesApart(input: {
  client: AgentHqApiClient
  workspaceId: string
  keyring: AuthorizedSenderKeyring
}): Promise<RelayMachine[]> {
  const { relayMachines, readRelayPresence } = await import('@adea-ai/api-client/relay-machines')
  const [{ nodes }, presence] = await Promise.all([
    input.client.listRuntimeNodes(input.workspaceId),
    readRelayPresence((path, init) => input.client.relayJson(path, init), input.workspaceId).catch(
      () => []
    ),
  ])
  return relayMachines({ nodes, keyring: input.keyring, presence })
}

/**
 * The workspace's Octy host as Adea keeps it (Settings › Octy). When it cannot be read, the choice
 * this page last made stands, else the default.
 */
async function octyHost(input: {
  client: AgentHqApiClient
  workspaceId: string
  fallback: string | 'off' | null
}): Promise<string | 'off' | null> {
  const { readOctyHost } = await import('@adea-ai/api-client/relay-machines')
  const read = await readOctyHost(
    (path, init) => input.client.relayJson(path, init),
    input.workspaceId
  ).catch(() => undefined)
  return read ? read.host : input.fallback
}

/**
 * Whether this person holds `runtime.invoke` in the workspace, as the connection was told; an
 * answer that cannot be read keeps today's choice (the Octy host).
 */
async function addresserCanInvoke(read: (() => Promise<boolean | undefined>) | undefined) {
  if (!read) return true
  return (await read().catch(() => undefined)) ?? true
}

/**
 * The machine that runs this person's turns. A member without `runtime.invoke` asks Agents only in
 * groups they are admitted to, so their connection serves their group turns, on a machine they
 * paired (#388); everyone else follows the workspace's Octy host.
 */
async function addresserChoice(
  machines: readonly RelayMachine[],
  host: string | 'off' | null,
  canInvoke: boolean
): Promise<RelayMachineChoice> {
  const { chooseAddresserMachine } = await import('@adea-ai/api-client/relay-machines')
  // Adea refuses a direct turn without `runtime.invoke`, so a member's turns are group turns.
  return chooseAddresserMachine(machines, host, { canInvoke, conversation: 'group' })
}

/**
 * A saved Octy host that can no longer run turns (or none at all) falls back to the one approved
 * machine that can, only when there is exactly one and this person may change the workspace's
 * choice. Adea keeps it as the choice, so every window and the machine itself agree on it, and the
 * caller tells the person which machine was picked. With two or more, or no right to change it,
 * nothing moves: the person picks.
 */
async function fallBackToSoleMachine(input: {
  client: AgentHqApiClient
  workspaceId: string
  machines: readonly RelayMachine[]
  choice: RelayMachineChoice
  canManage: () => Promise<boolean>
}): Promise<RelayMachine | undefined> {
  const { soleServingMachine, writeOctyHost } = await import('@adea-ai/api-client/relay-machines')
  const sole = soleServingMachine(input.machines, input.choice)
  if (!sole || !(await input.canManage().catch(() => false))) return undefined
  const saved = await writeOctyHost(
    (path, init) => input.client.relayJson(path, init),
    input.workspaceId,
    sole.deviceId
  ).catch(() => undefined)
  return saved?.host === sole.deviceId ? sole : undefined
}

/**
 * The sealed device calls to the chosen machine, which runs the turn and holds its own keys: a
 * plain call, and a queued one that waits for the machine while it is offline and is kept in this
 * browser, sealed and with wrapped keys only, so its answer is still collected after a reload.
 */
async function machineCall(input: {
  client: AgentHqApiClient
  workspaceId: string
  session: MachineRelaySession
  machine: RelayMachine
}) {
  const { createRelayDeviceCall, createRelayQueuedDeviceCall, indexedDbRelayQueuedStore } =
    await import('@adea-ai/api-client/relay-device-fetch')
  // The revision of the keyring the last call sealed under, so a read of the machine is kept only
  // while it lasts.
  let keyringRevision: number | undefined
  const options = {
    session: input.session,
    // Each call uses the newest keyring this browser trusts, so a revocation applies at once: it
    // reads the keyring, or reuses the one it has and the relay refuses the call if that is not
    // the newest.
    keyring: async (urgent?: boolean) => {
      const current = await input.session.approval(urgent)
      if (current.state !== 'approved') throw sessionNotApproved()
      keyringRevision = current.keyring.revision
      return current.keyring
    },
    post: (path: string, envelope: unknown) => input.client.relayEnvelope(path, envelope),
    workspaceId: input.workspaceId,
    runtimeNodeId: input.machine.runtimeNodeId,
    deviceId: input.machine.deviceId,
  }
  return {
    call: createRelayDeviceCall({
      ...options,
      keptKeyring: async () => {
        const kept = await input.session.keptKeyring()
        if (kept) keyringRevision = kept.revision
        return kept
      },
    }),
    queued: createRelayQueuedDeviceCall({
      ...options,
      respond: (path, init) => input.client.relayResponse(path, init),
      store: indexedDbRelayQueuedStore(input.workspaceId),
    }),
    keyringRevision: () => keyringRevision,
  }
}

/**
 * This session's reader of the workspace's encrypted sync log. Each call signs with the session's
 * own key and uses the newest keyring this browser trusts; the content keys are the ones the main
 * machine wrapped to this session. Adea and the object store only ever see sealed bytes.
 */
async function syncedLibraryFor(input: {
  client: AgentHqApiClient
  workspaceId: string
  controlPlaneWorkspaceId: string
  session: MachineRelaySession
}) {
  const [
    { createDeviceSync },
    { authorsFromKeyring, createIndexedSyncedSource, createSyncedLibrary },
    { createIndexedDbSyncIndex, createMemorySyncIndex },
  ] = await Promise.all([
    import('@adea-ai/api-client/device-sync'),
    import('@adea-ai/api-client/synced-library'),
    import('@adea-ai/api-client/device-sync-store'),
  ])
  // Sealed entries and queued sealed writes only; without IndexedDB the index lives in memory.
  const index = globalThis.indexedDB
    ? createIndexedDbSyncIndex({ controlPlaneWorkspaceId: input.controlPlaneWorkspaceId })
    : createMemorySyncIndex()
  const sync = createDeviceSync({
    outbox: index.outbox,
    ...input.client.syncTransport(),
    workspaceId: input.workspaceId,
    controlPlaneWorkspaceId: input.controlPlaneWorkspaceId,
    signingKey: () => input.session.signingKey(),
    keyring: async () => {
      const current = await input.session.approval()
      if (current.state !== 'approved') throw sessionNotApproved()
      return current.keyring
    },
    contentKeys: () => input.session.contentKeys(),
  })
  // Only an index that keeps its cursor across reloads acknowledges what it read.
  const acknowledge = Boolean(globalThis.indexedDB)
  return createSyncedLibrary(createIndexedSyncedSource({ sync, log: index.log, acknowledge }), {
    authors: async () => {
      const current = await input.session.approval()
      if (current.state !== 'approved') return {}
      return authorsFromKeyring(current.keyring)
    },
    selfKeyId: async () => (await input.session.identity()).keyId,
  })
}

/** What this browser has after connecting: whether sealed history opens, and its machines. */
export type MachineConnection = Readonly<{
  /** The content key opens this workspace's sealed history here. */
  historyOpens: boolean
  /** Every machine this browser could choose; empty when it may not command one. */
  machines: readonly RelayMachine[]
  /** The machine that runs this browser's turns, or why none does; null before approval. */
  choice: RelayMachineChoice | null
  /** This session's reader of the encrypted sync log; null while the browser is not approved. */
  synced: SyncedLibrary | null
  /**
   * The machine this connect made the workspace's Octy host because the saved choice could not run
   * turns and it was the only approved machine that could (`soleServingMachine`); the caller says so.
   */
  autoPicked?: RelayMachine
  /**
   * This plain member has no computer of their own that runs their group turns, and the workspace's
   * machines can take one (adea#503).
   */
  ownMachineOffered?: boolean
}>

/**
 * Reads the workspace's machines and the choice again, for the picker's presence. It changes no
 * routing: when the chosen machine itself changed (removed, or newly able to run turns), the caller
 * connects again. Null when this browser is not approved to command a machine.
 */
export async function readMachineSelection(input: {
  client: AgentHqApiClient
  workspaceId: string
  chosenDeviceId: string | 'off' | null
  /** Whether this person holds `runtime.invoke`; undefined when unknown. See `connectMachine`. */
  canInvoke?: () => Promise<boolean | undefined>
  session?: MachineRelaySession
}): Promise<Omit<MachineConnection, 'historyOpens' | 'synced' | 'autoPicked'> | null> {
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  if (!(await session.pinned())) return null
  // One request for the keyring, the machines, presence and the Octy host (adea#292); a server
  // without that route, or a client double without the call, reads the four routes as before.
  const batch = await input.client.readRelayMachines?.(input.workspaceId)
  if (batch) {
    const approval = await session.approvalOf(batch.keyring)
    if (approval.state !== 'approved') return null
    if (await readsHistoryOnly(session, approval.keyring)) return { machines: [], choice: null }
    if (!batch.nodes) throw new Error('RUNTIME_NODES_UNAVAILABLE')
    const [{ relayMachinesRead }, canInvoke] = await Promise.all([
      import('@adea-ai/api-client/relay-machines'),
      addresserCanInvoke(input.canInvoke),
    ])
    const { machines, host } = relayMachinesRead({ ...batch, nodes: batch.nodes }, approval.keyring)
    const chosen = host ? host.host : input.chosenDeviceId
    return { machines, choice: await addresserChoice(machines, chosen, canInvoke) }
  }
  const approval = await session.approval()
  if (approval?.state !== 'approved') return null
  if (await readsHistoryOnly(session, approval.keyring)) return { machines: [], choice: null }
  const [machines, host, canInvoke] = await Promise.all([
    loadMachinesApart({
      client: input.client,
      workspaceId: input.workspaceId,
      keyring: approval.keyring,
    }),
    octyHost({ ...input, fallback: input.chosenDeviceId }),
    addresserCanInvoke(input.canInvoke),
  ])
  return { machines, choice: await addresserChoice(machines, host, canInvoke) }
}

/** Whether this session is approved to read history only, so it commands no machine at all. */
async function readsHistoryOnly(
  session: MachineRelaySession,
  keyring: AuthorizedSenderKeyring
): Promise<boolean> {
  const { keyId } = await session.identity()
  return keyring.entries.find((entry) => entry.senderKeyId === keyId)?.scope === 'content'
}

/** The offer to connect one's own computer, for a plain member with none that runs their turns. */
async function ownMachineOffer(
  session: MachineRelaySession,
  canInvoke: boolean
): Promise<{ ownMachineOffered?: true }> {
  if (canInvoke || !(await session.ownMachines?.().catch(() => false))) return {}
  return { ownMachineOffered: true }
}

/** A fresh abandoned result per call; a superseded connection must not share mutable state. */
const abandonedConnection = (): MachineConnection => ({
  historyOpens: false,
  machines: [],
  choice: null,
  synced: null,
})

/**
 * Once this browser's relay is approved, opens the workspace's sealed history with the content key
 * a manager device wrapped to this session, and runs the workspace on one of the person's
 * machines: the one chosen in Settings › Octy, else the workspace's first machine. Lead turns and their children are
 * driven there and recorded on Adea, Octy's prompts and answers cross Adea sealed, and model
 * connections are read and changed there, where that machine's provider keys live. History opens
 * from the key alone, so it does not wait for, or depend on, any machine being reachable. A chosen
 * machine that is offline stays chosen, and one that can no longer run turns is reported: no other
 * machine stands in.
 */
export async function connectMachine(input: {
  client: AgentHqApiClient
  workspaceId: string
  /** Whether this member may change the connections and defaults of a machine others use. */
  canManage: () => Promise<boolean>
  /** A superseded connection must not publish drivers into a shared client. */
  current?: () => boolean
  /**
   * The Octy host this page last chose, used only when Adea's choice cannot be read: a machine's
   * relay id, `off`, or null for the default.
   */
  chosenDeviceId?: string | 'off' | null
  /**
   * Whether this person holds `runtime.invoke` (a workspace owner or admin). A member without it
   * runs only their own group turns, on a machine they paired, never on the Octy host (#388).
   * Undefined, or an answer that cannot be read, keeps the Octy host.
   */
  canInvoke?: () => Promise<boolean | undefined>
  session?: MachineRelaySession
}): Promise<MachineConnection> {
  const current = input.current ?? (() => true)
  if (!current()) return abandonedConnection()
  const onAdea = () => {
    input.client.useMachineModelConnections(input.workspaceId, null)
    input.client.useMachineLeadTurns(input.workspaceId, null)
    input.client.useMachineLeadEvents(input.workspaceId, null)
  }
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  // A browser that never trusted the workspace key stays quiet: no key, no request.
  const approval = (await session.pinned()) ? await session.approval() : null
  if (!current()) return abandonedConnection()
  if (approval?.state !== 'approved') {
    onAdea()
    input.client.useMachineContent(input.workspaceId, null)
    return { historyOpens: false, machines: [], choice: null, synced: null }
  }
  const workspaceId = approval.keyring.workspaceId
  const { createRelayContent } = await import('@adea-ai/api-client/relay-content')
  if (!current()) return abandonedConnection()
  const content = createRelayContent({ session, workspaceId })
  input.client.useMachineContent(input.workspaceId, content)
  // Synced files, artifacts and history open here from sealed copies, with no machine online.
  const synced = await syncedLibraryFor({
    client: input.client,
    workspaceId: input.workspaceId,
    controlPlaneWorkspaceId: workspaceId,
    session,
  })
  // A member approved to read history only opens sealed messages; it never commands a machine.
  const readsOnly = await readsHistoryOnly(session, approval.keyring)
  if (!current()) return abandonedConnection()
  if (readsOnly) {
    onAdea()
    const offer = await ownMachineOffer(session, await addresserCanInvoke(input.canInvoke))
    if (!current()) return abandonedConnection()
    return { historyOpens: true, machines: [], choice: null, synced, ...offer }
  }
  const machinesInput = { client: input.client, workspaceId: input.workspaceId }
  const [[machines, host], canInvoke] = await Promise.all([
    loadMachinesBatch({ ...machinesInput, keyring: approval.keyring }).then((batch) =>
      batch
        ? ([batch.machines, batch.host ? batch.host.host : (input.chosenDeviceId ?? null)] as const)
        : Promise.all([
            loadMachinesApart({ ...machinesInput, keyring: approval.keyring }).catch(() => []),
            octyHost({ ...input, fallback: input.chosenDeviceId ?? null }),
          ])
    ),
    addresserCanInvoke(input.canInvoke),
  ])
  if (!current()) return abandonedConnection()
  let choice = await addresserChoice(machines, host, canInvoke)
  if (!current()) return abandonedConnection()
  const autoPicked = choice.machine
    ? undefined
    : await fallBackToSoleMachine({
        client: input.client,
        workspaceId: input.workspaceId,
        machines,
        choice,
        canManage: input.canManage,
      })
  if (!current()) return abandonedConnection()
  if (autoPicked) choice = { machine: autoPicked, reason: 'chosen' }
  const picked = autoPicked ? { autoPicked } : {}
  if (!choice.machine) {
    onAdea()
    const offer = await ownMachineOffer(session, canInvoke)
    if (!current()) return abandonedConnection()
    return { historyOpens: true, machines, choice, synced, ...offer }
  }
  const [
    calls,
    { createRelayModelConnections },
    { createRelayLeadClient },
    { createRelayLeadTurn },
  ] = await Promise.all([
    machineCall({ ...input, session, machine: choice.machine }).catch(() => null),
    import('@adea-ai/api-client/relay-model-connections'),
    import('@adea-ai/api-client/relay-lead'),
    import('@adea-ai/api-client/relay-lead-turn'),
  ])
  if (!current()) return abandonedConnection()
  if (!calls) {
    onAdea()
    return { historyOpens: true, machines, choice, synced, ...picked }
  }
  // A plain member's own machine answers only them, so its keys and default model are theirs (#503).
  const canManage = choice.reason === 'own_machine' || (await input.canManage())
  if (!current()) return abandonedConnection()
  const { call, queued, keyringRevision } = calls
  input.client.useMachineModelConnections(
    input.workspaceId,
    createRelayModelConnections({
      call,
      workspaceId,
      adeaWorkspaceId: input.workspaceId,
      canManage,
    })
  )
  // Octy prompts are sealed for the machine, and sealed messages and turn events open here.
  // A turn for an offline machine waits for it, queued; it never moves to another machine.
  // The lead client reads the machine's features once per keyring revision, and adds the
  // conversation's project to an intent only for a machine that advertises it takes one.
  const lead = createRelayLeadClient({ call, queued, workspaceId, content, keyringRevision })
  input.client.useMachineLeadTurns(
    input.workspaceId,
    createRelayLeadTurn({
      request: (path, init) => input.client.relayJson(path, init),
      workspaceId: input.workspaceId,
      lead,
      // A group turn carries the group's recent messages and roster, as this person reads them; a
      // person's own direct chat carries what that Agent keeps about them (adea#440).
      leadContext: async (turn) => {
        const { withAgentMemoryContext } = await import('./agent-memory-relay')
        return withAgentMemoryContext({
          client: input.client,
          workspaceId: input.workspaceId,
          inner: groupLeadContextSource({ client: input.client, workspaceId: input.workspaceId }),
        })(turn)
      },
      jobTitles: {
        sealer: () => input.client.nameSealer(input.workspaceId),
        open: content.openField,
      },
      // What a completed turn proposed to remember is opened here and waits for the person's review.
      onMemoryProposals: async (turn) => {
        const { fileAgentMemoryProposals } = await import('./agent-memory-relay')
        return fileAgentMemoryProposals({
          client: input.client,
          workspaceId: input.workspaceId,
          content,
          ...turn,
        })
      },
    })
  )
  // The same client reads a turn's events and answers its questions, sealed here.
  input.client.useMachineLeadEvents(input.workspaceId, lead)
  return { historyOpens: true, machines, choice, synced, ...picked }
}

/**
 * One page of the agent sessions that run on one of the workspace's machines, the chosen one or
 * any other, read on that machine over the sealed relay. Read only. A machine that is offline is
 * refused with `RELAY_DEVICE_OFFLINE`; no other machine answers for it.
 */
export async function readMachineSessions(input: {
  client: AgentHqApiClient
  workspaceId: string
  machine: RelayMachine
  cursor?: string
  session?: MachineRelaySession
}) {
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  const approval = (await session.pinned()) ? await session.approval() : null
  if (approval?.state !== 'approved') throw sessionNotApproved()
  const [{ call }, { createRelayMachineSessions }] = await Promise.all([
    machineCall({ ...input, session }),
    import('@adea-ai/api-client/relay-sessions'),
  ])
  return createRelayMachineSessions({ call, workspaceId: approval.keyring.workspaceId }).list(
    input.cursor === undefined ? {} : { cursor: input.cursor }
  )
}

/** How long the list of machines is reused before the relay is asked again. */
const ACCOUNT_PEERS_TTL_MS = 15_000

/**
 * Whether a failed read says only that Adea is out of reach: not that this window may no longer read
 * it (a 4xx), nor that the workspace key changed (`RelaySessionError`).
 */
function outOfReach(error: unknown): boolean {
  if (error instanceof Error && error.name === 'RelaySessionError') return false
  const status = (error as { status?: unknown } | null)?.status
  return typeof status !== 'number' || status === 0 || status >= 500
}

/**
 * Dev work on the workspace's other machines through the relay (adea#315): each request is sealed
 * by this window's approved session to one machine and opened there by its app's Dev Runtime
 * (`PEER_DEV_RELAY_SCHEMA_VERSION`), never by its Pi host. That machine checks its own grant for
 * this session first, and asks its person the first time. Nothing waits in a queue: a machine
 * that is offline is refused at once.
 */
export async function createAccountPeerLink(input: {
  client: AgentHqApiClient
  workspaceId: string
  session?: MachineRelaySession
}): Promise<AccountPeerLink> {
  const [
    { createRelayDeviceCall, RelayDeviceError, RELAY_RATE_LIMIT_MAX_WAIT_MS },
    {
      directPeerUsesHarnessTimeout,
      PEER_DEV_COMMAND_LIFETIME_MS,
      PEER_DEV_RELAY_SCHEMA_VERSION,
      PEER_DEV_REQUEST_PATH,
    },
    { peerRefusalFromRelay },
    { createPeerDevSlots },
  ] = await Promise.all([
    import('@adea-ai/api-client/relay-device-fetch'),
    import('@adea-ai/types/peer-dev'),
    import('@adea-ai/types/peer-dev-answer'),
    import('@adea-ai/types/peer-dev-slots'),
  ])
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  /** `keyring` when this session may command a machine under it: not one approved to read history. */
  const commanding = async (keyring: AuthorizedSenderKeyring) => {
    const { keyId } = await session.identity()
    const own = keyring.entries.find((entry) => entry.senderKeyId === keyId)
    return own && own.scope !== 'content' ? keyring : undefined
  }
  const approved = async () => {
    const approval = (await session.pinned()) ? await session.approval() : null
    return approval?.state === 'approved' ? commanding(approval.keyring) : undefined
  }
  let listed: { at: number; machines: RelayMachine[] } | undefined
  const relayMachines = async (): Promise<RelayMachine[]> => {
    if (listed && Date.now() - listed.at < ACCOUNT_PEERS_TTL_MS) return listed.machines
    const keyring = await approved()
    if (!keyring) return []
    const machines = await loadMachines({
      client: input.client,
      workspaceId: input.workspaceId,
      keyring,
    })
    listed = { at: Date.now(), machines }
    return machines
  }
  /** The machines, or the last list while the relay cannot be asked; undefined before the first. */
  const knownMachines = () => relayMachines().catch(() => listed?.machines)
  const calls = new Map<string, ReturnType<typeof createRelayDeviceCall>>()
  const callFor = (machine: RelayMachine) => {
    let call = calls.get(machine.runtimeNodeId)
    if (!call) {
      call = createRelayDeviceCall({
        session,
        keyring: async () => {
          const keyring = await approved()
          if (!keyring) throw new RelayDeviceError('RELAY_SESSION_NOT_APPROVED', 0)
          return keyring
        },
        // An open terminal or chat asks many times a minute, so a call does not read the keyring
        // first each time: the relay refuses one sealed under any but the newest.
        keptKeyring: async () => {
          const kept = (await session.pinned()) ? await session.keptKeyring() : null
          return (kept && (await commanding(kept))) ?? null
        },
        // A post that got no answer may have reached the machine, which may have run it.
        post: (path: string, envelope: unknown) =>
          input.client.relayEnvelope(path, envelope).catch(() => {
            throw new RelayDeviceError('RELAY_OUTCOME_UNKNOWN', 0)
          }),
        workspaceId: input.workspaceId,
        runtimeNodeId: machine.runtimeNodeId,
        deviceId: machine.deviceId,
        lifetimeMs: PEER_DEV_COMMAND_LIFETIME_MS,
        payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
        // The machine takes an envelope once, one it answered "too many requests" too, so a
        // limited request is sealed again below and never posted again.
        singleAttempt: true,
      })
      calls.set(machine.runtimeNodeId, call)
    }
    return call
  }
  const slot = createPeerDevSlots()
  /** One request, sealed anew after a rate limit (which ran nothing) that is short enough to wait. */
  const sealAndSend = async (machine: RelayMachine, body: PeerDevRequest, attempt = 0) => {
    try {
      return await callFor(machine)({
        method: 'POST',
        path: PEER_DEV_REQUEST_PATH,
        body,
        long: directPeerUsesHarnessTimeout(body),
      })
    } catch (error) {
      const waitMs = error instanceof RelayDeviceError ? error.retryAfterMs : undefined
      if (waitMs === undefined || waitMs > RELAY_RATE_LIMIT_MAX_WAIT_MS || attempt >= 2) throw error
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      return sealAndSend(machine, body, attempt + 1)
    }
  }
  return {
    async machines() {
      // While Adea is out of reach the machines listed last stay: one lost read is no reason to
      // take every session on them off the page. A send still reads the list again first.
      const shown = await relayMachines().catch((error: unknown) =>
        outOfReach(error) ? (listed?.machines ?? []) : []
      )
      return shown
        .filter((machine) => machine.state === 'online' || machine.state === 'offline')
        .map((machine) => ({
          machineId: `${ACCOUNT_PEER_PREFIX}${machine.runtimeNodeId}`,
          name: machine.name,
          state: machine.state as 'online' | 'offline',
          ...(machine.install ? { install: machine.install } : {}),
        }))
    },
    async send(machineId, request) {
      const known = await knownMachines()
      // A list that could not be read says nothing about the machine's grant.
      if (!known) return { kind: 'refused', reason: 'unreachable', code: 'RELAY_UNAVAILABLE' }
      const machine = known.find(
        (candidate) => `${ACCOUNT_PEER_PREFIX}${candidate.runtimeNodeId}` === machineId
      )
      if (!machine) return { kind: 'refused', reason: 'revoked', code: 'RELAY_MACHINE_UNKNOWN' }
      if (machine.state === 'offline')
        return { kind: 'refused', reason: 'host_offline', code: 'RELAY_DEVICE_OFFLINE' }
      return slot(machineId, request, async (admitted) => {
        try {
          const answer = await sealAndSend(machine, admitted)
          return { kind: 'answered', status: answer.status, body: answer.body }
        } catch (error) {
          if (error instanceof RelayDeviceError) {
            // The machine may have dropped off since the list: read it again next time.
            if (error.code === 'RELAY_DEVICE_OFFLINE' && listed) listed = { ...listed, at: 0 }
            // Sent, and no usable answer came back: that machine may have run it. A 503 is a
            // refusal from before it ran.
            if (error.code === 'RELAY_UNAVAILABLE' && error.status >= 500 && error.status !== 503)
              return peerRefusalFromRelay('RELAY_OUTCOME_UNKNOWN', error.status)
            return peerRefusalFromRelay(error.code, error.status)
          }
          return { kind: 'refused', reason: 'unreachable', code: 'RELAY_UNAVAILABLE' }
        }
      })
    },
  }
}
