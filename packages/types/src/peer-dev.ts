/*
 * Dev work on a directly paired machine (adea#315): what one machine may ask another to do in its
 * Dev Runtime, and how much access each request needs. The work always runs on the machine that
 * holds the folder; the machine asking only reads the answers and the terminal output.
 *
 * A request travels as a sealed, signed `device_request` envelope (the same envelope relay
 * sessions use) to the machine's direct listener at PEER_DEV_PATH. The machine opens it, checks the
 * sender's control grant (control-grants.ts there) against the operation's tier and only then runs
 * it in its own scope. A `view` grant may read (`read` tier); starting or continuing work needs
 * `full` (`operate` tier). Anything not listed here is refused, so ops that touch the asking
 * machine itself (opening files in an editor, notifications) are never proxied.
 *
 * The tiers follow Orca's per-method permission tiers and T3 Code's narrowing-only access ladder;
 * no code from either is copied.
 */

/** The direct listener's route for Dev requests. */
export const PEER_DEV_PATH = '/v1/direct/dev'
/** The path a Dev request names inside its sealed `device_request`. */
export const PEER_DEV_REQUEST_PATH = '/v1/dev/peer'
/**
 * The `payloadSchemaVersion` a Dev request carries when it goes to a machine through the account
 * relay instead of its direct listener. It is in the envelope's signed header, so the machine's
 * relay client can hand the request to its Dev Runtime without opening any other envelope, and
 * Adea cannot turn a Pi command into a Dev request or back. A machine from before this answers
 * 404, which the asking app reads as "update Adea there".
 */
export const PEER_DEV_RELAY_SCHEMA_VERSION = 2
/**
 * The `payloadSchemaVersion` of a Dev request Octy sends through the account relay. The envelope is
 * sealed by the machine that runs Octy, and its plaintext carries Octy's own signed assertion
 * (`PeerDevOctyAssertion`): the machine checks Octy's grant, never the sending machine's.
 */
export const PEER_DEV_OCTY_RELAY_SCHEMA_VERSION = 3
/** The most bytes one sealed Dev envelope may have on the wire. */
export const PEER_DEV_MAX_ENVELOPE = 256 * 1024
/** The most bytes one request's JSON body may have once opened. */
export const PEER_DEV_MAX_BODY_BYTES = 64 * 1024
/** The same for `peer.roam`, whose messages and file pieces are larger than a Dev command. */
export const PEER_ROAM_MAX_BODY_BYTES = 144 * 1024
/** The most bytes of answers or events one `peer.roam` answer holds: it is sealed as one piece. */
export const PEER_ROAM_MAX_ANSWER_BYTES = 900 * 1024
/** The file bytes one `peer.roam` request can carry once they are base64. */
export const PEER_ROAM_FILE_CHUNK_BYTES = 96 * 1024
/** A preview chunk, before encoding inside the authenticated Dev envelope. */
export const PEER_PREVIEW_MAX_CHUNK_BYTES = 24 * 1024
/** A file read window that fits in a sealed envelope after base64 encoding. */
export const PEER_FILE_MAX_READ_BYTES = 96 * 1024
/** A text save that fits in the opened request body after base64 encoding. */
export const PEER_FILE_MAX_WRITE_BYTES = 32 * 1024
/** The most terminal input bytes one write carries. */
export const PEER_TERMINAL_MAX_WRITE_BYTES = 16 * 1024
/** The most terminal output bytes one read returns. */
export const PEER_TERMINAL_MAX_READ_BYTES = 96 * 1024
/** The longest a terminal read waits for output before it answers with none. */
export const PEER_TERMINAL_MAX_WAIT_MS = 1_500
/** The longest a sealed Dev request is valid: a recorded one cannot run later than this. */
export const PEER_DEV_COMMAND_LIFETIME_MS = 2 * 60_000
/**
 * Time for a Direct request that probes an executable, starts a harness handshake, checks out a
 * worktree, commits (a repository's hooks may run for a while), or lists, bundles or fast-forwards
 * a synced folder.
 */
export const DIRECT_PEER_HARNESS_TIMEOUT_MS = 60_000
/** Dev requests one paired machine may have open at once, from all its addresses together. */
export const PEER_DEV_IN_FLIGHT_PER_PEER = 6
export const PEER_PLACEMENT_MAX_TARGETS = 8
export const PEER_PLACEMENT_MAX_PRESSURE = 950
export const PEER_PLACEMENT_MAX_QUEUE = 32
/** A preparing session consumes this many slots in the placement queue. */
export const PEER_PLACEMENT_PREPARING_WEIGHT = 2

/** What a request needs: `read` lists and reads, `operate` starts or changes work. */
export type PeerAccessTier = 'read' | 'operate'
/** What the machine's grant gives the asking machine (control-grants.ts `ControlAccess`). */
export type PeerAccess = 'full' | 'view'

/** Repository content requires full access, like folder sync. Metadata about
 * sessions and projects remains available under a view grant. */
const PEER_REPOSITORY_READ_OPERATIONS = {
  'dev.files.stat': 'operate',
  'dev.files.read': 'operate',
  'dev.files.list': 'operate',
  'dev.files.find': 'operate',
  'dev.files.search': 'operate',
  'dev.git.status': 'operate',
  'dev.git.watch': 'operate',
  'dev.git.diff': 'operate',
  'dev.git.history': 'operate',
  'dev.sandbox.guest': 'operate',
} as const

export function isPeerRepositoryRead(operation: string): boolean {
  return Object.hasOwn(PEER_REPOSITORY_READ_OPERATIONS, operation)
}

const PEER_SESSION_RESOURCE_READ_OPERATIONS = {
  'dev.resources.processes': 'operate',
  'dev.resources.metrics': 'operate',
  'dev.resources.ports': 'operate',
} as const

export function isPeerSessionResourceRead(operation: string): boolean {
  return Object.hasOwn(PEER_SESSION_RESOURCE_READ_OPERATIONS, operation)
}

/**
 * Review of a session's work from a phone or browser (adea#407): its stored transcript, its pull or
 * merge request with the checks, and publishing its branch. Push and create run with that machine's
 * own Git credentials, so all of these need `full` and a person: Octy's grant never carries them.
 */
const PEER_SESSION_REVIEW_OPERATIONS = {
  'dev.session.history': 'operate',
  'dev.github.repository': 'operate',
  'dev.github.pullRequestSummaries': 'operate',
  'dev.github.checks': 'operate',
  'dev.github.pushPlan': 'operate',
  'dev.github.pushCommit': 'operate',
  'dev.github.createPullRequest': 'operate',
  'dev.gitlab.repository': 'operate',
  'dev.gitlab.pullRequestSummaries': 'operate',
  'dev.gitlab.checks': 'operate',
  'dev.gitlab.createPullRequest': 'operate',
  'dev.git.pushPlan': 'operate',
  'dev.git.pushCommit': 'operate',
} as const

/** Whether a request is one only a person may make of another machine, never Octy. */
export function isPeerSessionReview(operation: string): boolean {
  return Object.hasOwn(PEER_SESSION_REVIEW_OPERATIONS, operation)
}

/**
 * Every operation a paired machine may ask for, with its tier. `peer.*` entries are the listener's
 * own (who the machine is, terminal output and input); the rest are ordinary Dev Runtime
 * operations, run in the machine's own scope.
 */
export const PEER_DEV_OPERATIONS = {
  ...PEER_REPOSITORY_READ_OPERATIONS,
  ...PEER_SESSION_RESOURCE_READ_OPERATIONS,
  ...PEER_SESSION_REVIEW_OPERATIONS,
  'peer.hello': 'read',
  'peer.placement.inspect': 'operate',
  'peer.placement.start': 'operate',
  'peer.terminal.read': 'read',
  'peer.terminal.write': 'operate',
  'peer.preview.open': 'operate',
  'peer.preview.exchange': 'operate',
  'peer.preview.close': 'operate',
  'dev.project.list': 'read',
  'dev.project.get': 'read',
  'dev.project.folderList': 'read',
  // A new project on that machine from another one's Add project palette: the folders it already
  // approved are listed with `view`; browsing its disk, approving a folder and binding it to a
  // project change what the machine holds, so they need `full`. The folder is opened and its path
  // checked there, as when its own window picks one.
  'dev.project.bookmarks': 'read',
  'dev.project.browse': 'operate',
  'dev.project.authorizeRoot': 'operate',
  'dev.project.import': 'operate',
  'dev.worktree.list': 'read',
  'dev.worktree.create': 'operate',
  'dev.files.write': 'operate',
  'dev.git.commit': 'operate',
  'dev.git.stage': 'operate',
  'dev.git.unstage': 'operate',
  'dev.session.list': 'read',
  'dev.session.get': 'read',
  'dev.terminal.list': 'read',
  'dev.session.create': 'operate',
  'dev.session.rename': 'operate',
  'dev.session.archive': 'operate',
  'dev.session.unarchive': 'operate',
  'dev.session.delete': 'operate',
  'dev.session.launchDefault': 'operate',
  'dev.session.launchHarness': 'operate',
  'dev.session.resumeHarness': 'operate',
  // A session on another machine sleeps and wakes there (adea#394).
  'dev.session.sleep': 'operate',
  'dev.session.wake': 'operate',
  'dev.sandbox.status': 'operate',
  'dev.sandbox.restart': 'operate',
  'dev.sandbox.saveFile': 'operate',
  'dev.sandbox.gitIndex': 'operate',
  'dev.terminal.create': 'operate',
  'dev.terminal.resize': 'operate',
  'dev.terminal.signal': 'operate',
  'dev.terminal.terminate': 'operate',
  // Remote control of a running session (adea#407): the harness's runs and the permission prompts
  // its host holds are read with `view`; answering a prompt and the session's follow-up queue
  // change what the agent does, so they need `full`. Both run through the host's own approval
  // authority and follow-up queue, with their session, generation, digest and version checks.
  'dev.harness.runs': 'read',
  'dev.session.answerHarnessApproval': 'operate',
  'dev.session.answerHarnessQuestion': 'operate',
  'dev.session.followUps': 'operate',
  // Steering a running turn (adea#451) changes what the agent does, as the queue does.
  'dev.session.steer': 'operate',
  // The machine's own harnesses (#332): discovery and install run there, never on the asker.
  'dev.harness.inventory': 'read',
  'dev.harness.installStatus': 'read',
  'dev.harness.inventoryRefresh': 'operate',
  'dev.harness.install': 'operate',
  'dev.harness.updateCheck': 'operate',
  'dev.harness.update': 'operate',
  // Execution prerequisites on that machine (#330): installs run there, after the person approved.
  'dev.prerequisites.status': 'read',
  'dev.prerequisites.install': 'operate',
  'dev.prerequisites.cancel': 'operate',
  'dev.prerequisites.defer': 'operate',
  // Octy's access on that machine (Settings › Octy › Machines), kept and changed only there.
  'dev.machine.octyGet': 'read',
  // The machine's latest usage-limit rows (adea#403, peer-usage-limits.ts): plan usage and the
  // verified account digest only, never a credential, so one account on two machines shows once.
  'peer.usage.limits': 'read',
  // The machine's Pi Roam (adea#472, roam-routes.ts), only for the devices of the person it belongs
  // to: conversations are theirs, and a run there is paid by them, so it needs `full`.
  'peer.roam': 'operate',
  // Folder sync (adea#317, folder-sync.ts): only for a pair that machine accepted from this one,
  // inside that pair's folder. Reading a folder's files is as much as running in it, so every
  // step needs `full`; a grant narrowed to `view` stops the pair at its next request.
  'peer.sync.open': 'operate',
  'peer.sync.close': 'operate',
  'peer.sync.manifest': 'operate',
  'peer.sync.read': 'operate',
  'peer.sync.write': 'operate',
  'peer.sync.delete': 'operate',
  'peer.sync.bundle': 'operate',
  'peer.sync.apply': 'operate',
} as const satisfies Record<string, PeerAccessTier>

export type PeerDevOperation = keyof typeof PEER_DEV_OPERATIONS

export function isPeerDevOperation(value: unknown): value is PeerDevOperation {
  return typeof value === 'string' && Object.hasOwn(PEER_DEV_OPERATIONS, value)
}

/** The tier an operation needs; undefined for one a paired machine may never ask for. */
export function peerDevTier(operation: unknown): PeerAccessTier | undefined {
  return isPeerDevOperation(operation) ? PEER_DEV_OPERATIONS[operation] : undefined
}

/** Whether an operation only reads, so one whose answer was lost may be asked again as it is. */
export function isPeerDevRead(operation: string): boolean {
  return (
    peerDevTier(operation) === 'read' ||
    isPeerRepositoryRead(operation) ||
    isPeerSessionResourceRead(operation)
  )
}

/**
 * Set beside Octy's assertion on a change (an `operate` operation) by the machine that runs Octy,
 * when its agent host asked the person or matched their standing rule first (adea#448). A machine
 * asked for a change without it refuses, so an older host is never taken to have asked.
 */
export const PEER_DEV_OCTY_ASKED = 1

/** Whether an access lets its holder make a request of that tier. */
export function peerAccessAllows(access: PeerAccess, tier: PeerAccessTier): boolean {
  return tier === 'read' || access === 'full'
}

/** A resource binding as a Dev command carries it (`DevResourceBinding`). */
export type PeerResourceBinding = Readonly<{ kind: string; id: string; generation: number }>

/** One request, as the asking machine seals it. */
export type PeerDevRequest = Readonly<{
  v: 1
  operation: PeerDevOperation
  body: Readonly<Record<string, unknown>>
  resource?: PeerResourceBinding
  /**
   * The asking side's key for a change it may send again (a follow-up after a lost answer). The
   * machine scopes it to the sender before the Dev Runtime sees it, so two senders never share one.
   */
  idempotencyKey?: string
}>

export function directPeerUsesHarnessTimeout(request: PeerDevRequest): boolean {
  return (
    request.operation === 'dev.session.launchHarness' ||
    request.operation === 'dev.session.launchDefault' ||
    request.operation === 'dev.session.resumeHarness' ||
    request.operation === 'dev.session.wake' ||
    request.operation === 'dev.worktree.create' ||
    request.operation === 'dev.git.commit' ||
    request.operation === 'peer.placement.start' ||
    request.operation === 'peer.sync.manifest' ||
    request.operation === 'peer.sync.bundle' ||
    request.operation === 'peer.sync.apply' ||
    (request.operation === 'dev.harness.inventoryRefresh' && request.body.probe !== 'none')
  )
}

/** An idempotency key a sender may name: printable ASCII, room left for the machine's prefix. */
export const PEER_IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,96}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The JSON size of a value, or Infinity when it cannot be serialized. */
export function peerJsonBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** A resource binding, strictly: three keys, bounded strings, a non-negative integer. */
export function parsePeerResource(value: unknown): PeerResourceBinding | undefined {
  if (!isRecord(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== 3 || !['kind', 'id', 'generation'].every((key) => keys.includes(key)))
    return undefined
  const { kind, id, generation } = value
  if (typeof kind !== 'string' || !/^[a-z_]{1,32}$/.test(kind)) return undefined
  if (typeof id !== 'string' || id.length < 1 || id.length > 256) return undefined
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0)
    return undefined
  return { kind, id, generation }
}

/**
 * A request as the machine reads it, or undefined: unknown keys, an operation not listed, a body
 * that is not an object or is larger than its operation may send are all refused.
 */
export function parsePeerDevRequest(value: unknown): PeerDevRequest | undefined {
  if (!isRecord(value)) return undefined
  const allowed = new Set(['v', 'operation', 'body', 'resource', 'idempotencyKey'])
  if (Object.keys(value).some((key) => !allowed.has(key))) return undefined
  if (value.v !== 1 || !isPeerDevOperation(value.operation) || !isRecord(value.body))
    return undefined
  const most = value.operation === 'peer.roam' ? PEER_ROAM_MAX_BODY_BYTES : PEER_DEV_MAX_BODY_BYTES
  if (peerJsonBytes(value.body) > most) return undefined
  let resource: PeerResourceBinding | undefined
  if (value.resource !== undefined) {
    resource = parsePeerResource(value.resource)
    if (!resource) return undefined
  }
  const key = value.idempotencyKey
  if (key !== undefined && (typeof key !== 'string' || !PEER_IDEMPOTENCY_KEY.test(key)))
    return undefined
  return {
    v: 1,
    operation: value.operation,
    body: value.body,
    ...(resource ? { resource } : {}),
    ...(typeof key === 'string' ? { idempotencyKey: key } : {}),
  }
}

/** Which install of Adea a machine runs: Adea Desktop (the app) or Adea Server (`adea serve`). */
export type AdeaInstallKind = 'desktop' | 'server'

/** An install of Adea and its release version, as the machine reports it. */
export type AdeaInstall = Readonly<{ kind: AdeaInstallKind; version: string }>

const INSTALL_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/

/** An install a machine reported, or undefined when it reported none or something else. */
export function parseAdeaInstall(value: unknown): AdeaInstall | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind !== 'desktop' && value.kind !== 'server') return undefined
  if (typeof value.version !== 'string' || !INSTALL_VERSION.test(value.version)) return undefined
  return { kind: value.kind, version: value.version }
}

/**
 * Octy's proof inside a Dev request (PEER_DEV_OCTY_RELAY_SCHEMA_VERSION): Octy's public signing key,
 * the certificate the sending machine's device key signed for it, and Octy's signature over this
 * one request. Built and checked by the desktop's octy-identity.ts, with the relay protocol's keys.
 */
export type PeerDevOctyAssertion = Readonly<{
  v: 1
  /** Octy's Ed25519 public key, raw, base64url. */
  key: string
  /** The sending machine's signature binding `key` to the workspace and to itself. */
  cert: string
  /** Octy's signature over the workspace, the envelope's command id and the request. */
  sig: string
}>

const RAW_KEY = /^[A-Za-z0-9_-]{43}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/

export function parsePeerDevOctyAssertion(value: unknown): PeerDevOctyAssertion | undefined {
  if (!isRecord(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== 4 || !['v', 'key', 'cert', 'sig'].every((key) => keys.includes(key)))
    return undefined
  const { key, cert, sig } = value
  if (value.v !== 1 || typeof key !== 'string' || !RAW_KEY.test(key)) return undefined
  if (typeof cert !== 'string' || !SIGNATURE.test(cert)) return undefined
  if (typeof sig !== 'string' || !SIGNATURE.test(sig)) return undefined
  return { v: 1, key, cert, sig }
}

/** Who answered `peer.hello`: its own Dev scope (what its records carry) and its label. */
export type PeerHello = Readonly<{
  scope: Readonly<{ accountId: string; workspaceId: string; runtimeNodeId: string }>
  label: string
  /** What this machine's grant there allows. */
  access: PeerAccess
  /** The install that answered for the machine; machines from before it leave it out. */
  install?: AdeaInstall
  /** The owning host has a provider for new Worktree sessions. */
  worktreeSessions?: true
  /** The owning host reports its Sandbox provider ready to start sessions. */
  sandboxSessions?: true
  /** The machine answers `peer.usage.limits` (adea#403). */
  usageLimits?: true
  /** Pi Roam is in use there, and this device may use it (`peer.roam`). */
  roam?: true
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function parsePeerHello(value: unknown): PeerHello | undefined {
  if (!isRecord(value) || !isRecord(value.scope)) return undefined
  const scope = value.scope
  const ids = [scope.accountId, scope.workspaceId, scope.runtimeNodeId]
  if (!ids.every((id) => typeof id === 'string' && UUID.test(id))) return undefined
  if (typeof value.label !== 'string' || value.label.length < 1 || value.label.length > 128)
    return undefined
  if (value.access !== 'full' && value.access !== 'view') return undefined
  const install = parseAdeaInstall(value.install)
  return {
    scope: {
      accountId: scope.accountId as string,
      workspaceId: scope.workspaceId as string,
      runtimeNodeId: scope.runtimeNodeId as string,
    },
    label: value.label,
    access: value.access,
    ...(install ? { install } : {}),
    ...(value.worktreeSessions === true ? { worktreeSessions: true as const } : {}),
    ...(value.sandboxSessions === true ? { sandboxSessions: true as const } : {}),
    ...(value.usageLimits === true ? { usageLimits: true as const } : {}),
    ...(value.roam === true ? { roam: true as const } : {}),
  }
}

/** `peer.terminal.read`'s answer: output from `sequence` up to `nextSequence`. */
export type PeerTerminalChunk = Readonly<{
  sequence: string
  nextSequence: string
  /** The bytes, base64. */
  data: string
  /** Set once the terminal ended or its output can no longer be read. */
  closed?: 'exited' | 'lost'
}>

const UINT64 = /^(0|[1-9][0-9]{0,19})$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

export function parsePeerTerminalChunk(value: unknown): PeerTerminalChunk | undefined {
  if (!isRecord(value)) return undefined
  const { sequence, nextSequence, data, closed } = value
  if (typeof sequence !== 'string' || !UINT64.test(sequence)) return undefined
  if (typeof nextSequence !== 'string' || !UINT64.test(nextSequence)) return undefined
  if (BigInt(nextSequence) < BigInt(sequence)) return undefined
  if (typeof data !== 'string' || data.length > (PEER_TERMINAL_MAX_READ_BYTES * 4) / 3 + 4)
    return undefined
  if (!BASE64.test(data)) return undefined
  if (closed !== undefined && closed !== 'exited' && closed !== 'lost') return undefined
  return { sequence, nextSequence, data, ...(closed ? { closed } : {}) }
}
