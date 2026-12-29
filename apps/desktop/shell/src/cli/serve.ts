// `adea serve`: this machine's durable Pi agent, headless. It is the desktop app's own Pi device
// (pi-device/index.ts) composed without a window: pair to the chosen workspace as a runtime node,
// run the pinned Pi host on loopback, and hold the relay Adea routes the workspace's Pi turns
// through. Provider keys and turns stay on the machine.
//
// Nothing listens beyond loopback. Browsers and phones reach this machine only through the
// end-to-end encrypted relay, and only once a manager device approved their session key. When this
// machine manages the workspace's keyring, its approvals are the operator's: the request waits in
// `relay-approvals.json` until `adea sessions approve <code>` (or `deny`) answers it, after the
// operator compared both codes. `adea sessions revoke <code>` takes an approved key back the same
// way: serve revokes it in the next signed keyring revision, which also rotates the content key.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

import {
  piRelayApproversLine,
  piRelayKeyFingerprint,
  relayKeyAccess,
} from '../../../../../packages/types/src/pi-device-relay'

import type { DesktopSession } from '@adea-ai/auth/desktop'
import { relaySigningKeyPairFromSeed } from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { createRoamTurns } from '../local-agent/roam-turns'
import type { DirectListenScope } from '../pi-device/direct-listener'
import { createPiDeviceManager, PI_HOST_DEFAULT_PORT, type PiDeviceStatus } from '../pi-device'
import type { PiHostBundle } from '../pi-device/host'
import type { PiSyncKinds } from '../pi-device/sync/surface'
import {
  answerRelaySessionApprovals,
  revokeRelaySessionKey,
  type KeyringInput,
  type RelaySessionApprovalPrompt,
  type RelayApprovalDecision,
} from '../pi-device/relay-keyring'
import { createDeviceDirectMachines } from '../pi-device/direct-machines'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from '../pi-device/identity'
import { deriveLocalPiDevicePairing } from '../pi-device/local-pairing'
import { isLanAddress } from '../pi-device/direct-listener'
import { startLanAdvertiser, type LanAdvert, type LanAdvertiser } from '../lan/lan-discovery'
import type { HeadlessDevRuntime } from './dev-runtime'
import { runInRoam, type HeadlessRoam } from './roam'
import { startDirectService, type DirectService } from './direct'
import { uncachedSecretStore } from './secret-store'
import {
  CLI_SHELL_ORIGIN,
  CliSessionNotSavedError,
  cliSignInReplaced,
  createCliSessionBroker,
  liveCliSession,
  refreshCliSession,
  saveCliSession,
} from './sign-in'
import {
  isServeStopRequested,
  readCliConfig,
  writeCliConfig,
  type CliConfig,
  readRelayApprovals,
  readRelayRevocations,
  takeRunRequest,
  writeApprovedRelaySessions,
  writeRelayApprovals,
  writeRunAnswer,
  writeServeStatus,
  type ApprovedRelaySession,
  type CliServeStatus,
} from './state'

/** How long a session request waits for the operator before it is declined. */
const RELAY_APPROVAL_WAIT_MS = 120_000
/** How often serve re-checks the session, the chosen workspace and the host. */
const SERVE_RECONCILE_MS = 30_000
const ROAM_STATUS_MS = 2_000
const RUN_POLL_MS = 1_000
/** `adea run` gives up on a request that was not taken by then. */
const RUN_FRESH_MS = 15_000
/** How old a session may grow before serve refreshes (and so rotates) it. */
const SESSION_REFRESH_MS = 12 * 60 * 60_000
/** How often serve checks whether the session is due; a restart checks at once. */
const SESSION_CHECK_MS = 60 * 60_000
/**
 * How soon a refresh the cloud did not answer is asked for again. It may have been stored, and only
 * for five minutes does the cloud answer it again, so the hourly check would come too late.
 */
const REFRESH_RETRY_MS = [5_000, 25_000, 90_000] as const
/** The cloud's desktop session lifetime (packages/auth desktop-server DEFAULT_SESSION_TTL_MS). */
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000

type Timer = ReturnType<typeof setInterval>

/** Another person chose these names, so nothing in them may drive the operator's terminal. */
const printable = (name: string) => name.replace(/[\p{Cc}\p{Cf}]/gu, '')

/** Who asks for what, in the operator's words. */
export function relayApprovalAsk(
  prompt: Pick<RelaySessionApprovalPrompt, 'access' | 'isSelf' | 'kind' | 'label' | 'memberName'>
): string {
  const label = printable(prompt.label)
  const who = prompt.isSelf ? `"${label}"` : `"${label}" of ${printable(prompt.memberName)}`
  if (prompt.access === 'content') return `${who} asks to read this workspace's history.`
  if (prompt.access === 'commands') return `${who} asks to run work on your machines.`
  if (prompt.isSelf) return `${who} asks to run work on your own machines.`
  return prompt.kind === 'device'
    ? `${who} asks to join this workspace. It runs work only for them.`
    : `${who} asks to run work on their own machines only.`
}

/**
 * Waits for the operator's decision on one session request. The request is listed for
 * `adea sessions` and announced on stderr with both codes; no answer in time declines it, and the
 * browser can ask again.
 */
export function createOperatorApproval(
  input: Readonly<{
    dataDir: string
    log: (line: string) => void
    waitMs?: number
    pollMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    /** The line that announces a request; a relay session's request by default. */
    announce?: (prompt: RelaySessionApprovalPrompt) => string
  }>
): (prompt: RelaySessionApprovalPrompt, withdrawn?: AbortSignal) => Promise<RelayApprovalDecision> {
  const waitMs = input.waitMs ?? RELAY_APPROVAL_WAIT_MS
  const pollMs = input.pollMs ?? 1_000
  const sleep = input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = input.now ?? Date.now
  const settle = (code: string) => {
    const file = readRelayApprovals(input.dataDir)
    const decision = file.decisions[code]
    writeRelayApprovals(input.dataDir, {
      pending: file.pending.filter((entry) => entry.sessionFingerprint !== code),
      decisions: Object.fromEntries(Object.entries(file.decisions).filter(([key]) => key !== code)),
    })
    return decision === 'approve' ? true : decision === 'deny' ? 'denied' : false
  }
  return async (prompt, withdrawn) => {
    const code = prompt.sessionFingerprint
    const file = readRelayApprovals(input.dataDir)
    writeRelayApprovals(input.dataDir, {
      pending: [
        ...file.pending.filter((entry) => entry.sessionFingerprint !== code),
        {
          label: printable(prompt.isSelf ? prompt.label : `${prompt.label} (${prompt.memberName})`),
          sessionFingerprint: code,
          deviceFingerprint: prompt.deviceFingerprint,
          requestedAt: prompt.requestedAt,
        },
      ],
      decisions: file.decisions,
    })
    input.log(
      input.announce?.(prompt) ??
        `${relayApprovalAsk(prompt)} Approve only if that ` +
          `${prompt.kind === 'device' ? 'machine' : 'session'} shows ` +
          `${code} and shows this machine's code ${prompt.deviceFingerprint}: ` +
          `adea sessions approve ${code}   (or: adea sessions deny ${code})`
    )
    const deadline = now() + waitMs
    while (now() < deadline) {
      if (withdrawn?.aborted) break
      if (readRelayApprovals(input.dataDir).decisions[code] !== undefined) return settle(code)
      await sleep(pollMs)
    }
    // An answer given after the last look and before the deadline was told "Approved." or "Denied.".
    const answered = settle(code)
    if (answered !== false || withdrawn?.aborted) return answered
    input.log(`the session request ${code} was not answered in time and was declined`)
    return false
  }
}

type KeyringEntry = ApprovedRelaySession & Readonly<{ senderKeyId: string }>

/**
 * The sessions and machines this manager device's stored keyring lists, without its own key. It
 * is read for the listing and to find a code's key; revoking re-verifies the keyring's signature.
 */
async function keyringSessions(
  statePath: string,
  identity: KeyringInput['identity']
): Promise<KeyringEntry[]> {
  try {
    const own = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    const keyring = JSON.parse(readFileSync(statePath, 'utf8')) as { entries?: unknown }
    if (!Array.isArray(keyring.entries)) return []
    const sessions: KeyringEntry[] = []
    for (const entry of keyring.entries as Array<Record<string, unknown>>) {
      if (
        typeof entry?.senderKeyId !== 'string' ||
        entry.senderKeyId === own.keyId ||
        typeof entry.signingPublicKey !== 'string' ||
        typeof entry.approvedAt !== 'string'
      )
        continue
      sessions.push({
        senderKeyId: entry.senderKeyId,
        fingerprint: await piRelayKeyFingerprint(entry.signingPublicKey),
        kind: entry.kind === 'device' ? 'device' : 'session',
        access: relayKeyAccess(entry.scope as 'content' | 'own' | undefined),
        approvedAt: entry.approvedAt,
        ...(typeof entry.revokedAt === 'string' ? { revokedAt: entry.revokedAt } : {}),
      })
    }
    return sessions
  } catch {
    return []
  }
}

/**
 * A manager device's approval round with the operator's revocations in front of it: each code
 * `adea sessions revoke` asked for that is still approved is revoked in a signed keyring revision
 * (one at a time with approvals, so revisions never race), and the approved keys are then listed for
 * `adea sessions`. A revocation the cloud refused stays requested and is retried on the next round.
 */
export function keepRelaySessions(
  input: Readonly<{
    dataDir: string
    log: (line: string) => void
    answer?: typeof answerRelaySessionApprovals
    revoke?: typeof revokeRelaySessionKey
  }>
): typeof answerRelaySessionApprovals {
  const answer = input.answer ?? answerRelaySessionApprovals
  const revoke = input.revoke ?? revokeRelaySessionKey
  // Said once for each code: it stays true until someone makes this machine a manager.
  const unmanaged = new Set<string>()
  const list = async (run: KeyringInput) =>
    writeApprovedRelaySessions(
      input.dataDir,
      (await keyringSessions(run.statePath, run.identity)).map(
        ({ senderKeyId: _key, ...session }) => session
      )
    )
  return async (run) => {
    const requested = new Set(readRelayRevocations(input.dataDir))
    for (const entry of requested.size > 0
      ? await keyringSessions(run.statePath, run.identity)
      : []) {
      if (entry.revokedAt !== undefined || !requested.has(entry.fingerprint)) continue
      const result = await revoke({ ...run, senderKeyId: entry.senderKeyId })
      if (typeof result === 'string') {
        if (result !== 'not_manager')
          input.log(`could not revoke ${entry.fingerprint} (${result}); retrying`)
        else if (!unmanaged.has(entry.fingerprint)) {
          unmanaged.add(entry.fingerprint)
          input.log(
            `could not revoke ${entry.fingerprint}: this machine does not manage the workspace's machines. In ADEA on one that does, choose Make manager for this machine in Settings › Your machines, and it is revoked then`
          )
        }
        await list(run)
        return result
      }
      input.log(`revoked ${entry.fingerprint}: it can no longer reach this workspace's machines`)
    }
    const answered = await answer(run)
    await list(run)
    return answered
  }
}

export type ServeOptions = Readonly<{
  dataDir: string
  cloudOrigin: string
  store: VaultKeyStore
  bundle: PiHostBundle | undefined
  softwareVersion: string
  port?: number
  displayName?: string
  /**
   * `--listen`: also accept direct pairing on this scope's address (direct.ts). Off unless given;
   * without it nothing listens beyond loopback.
   */
  listen?: DirectListenScope
  /** This machine's Pi Roam, which runs every agent turn asked of it. */
  startRoam?: (log: (line: string) => void) => HeadlessRoam
  /** Opt-in in-process Dev Runtime for already-admitted direct requests. */
  startDevRuntime?: (
    log: (line: string) => void,
    roam: Pick<HeadlessRoam, 'session'>
  ) => HeadlessDevRuntime
  /**
   * `--advertise`: tell ADEA apps on the LAN that this machine pairs (lan/lan-discovery.ts). Off
   * unless given, and only with a LAN listener; it advertises the machine code and routes, never
   * a pairing code, and seeing the advert grants nothing.
   */
  advertise?: boolean
  /** Seam for tests: the system's multicast DNS advertiser otherwise. */
  startAdvertiser?: typeof startLanAdvertiser
  /**
   * The executable that runs the pi-host bundle. A packaged CLI names the Bun shipped beside it;
   * omitted, the Pi device uses this process's own runtime.
   */
  runtime?: string
  log?: (line: string) => void
  fetchImpl?: typeof fetch
  /** Seams for tests: the desktop's own starters are used otherwise. */
  start?: Parameters<typeof createPiDeviceManager>[0]['start']
  now?: () => number
  refreshRetryMs?: readonly number[]
}>

export type ServeHandle = Readonly<{
  /** Resolves with each reconcile's status. */
  reconcile(): Promise<PiDeviceStatus>
  refreshSession(): Promise<string>
  stop(): Promise<boolean>
  stopRequested?(): boolean
}>

/**
 * One serve log line as it is written: stamped in ISO-8601 UTC, since a service's log (serve.log
 * on Windows, launchd's file on macOS) has no other clock, and a line is read against the Pi host
 * log beside it. `adea serve` writes every line through this, whichever writer it is given.
 */
export function stampServeLine(line: string, now: () => number = Date.now): string {
  return `${new Date(now()).toISOString()} adea: ${line}`
}

/**
 * Says when this machine cannot answer approval requests, once per change: a round that keeps
 * failing would otherwise leave every browser that asks it waiting with no trace of why.
 */
export function approvalRoundLog(log: (line: string) => void) {
  let trouble: string | undefined
  return (outcome: string, step?: string) => {
    const now =
      outcome === 'refused' || outcome === 'failed'
        ? `${outcome}${step ? ` (${step})` : ''}`
        : undefined
    if (now === trouble) return
    trouble = now
    log(now ? `answering approval requests ${now}; retrying` : 'answering approval requests again')
  }
}

/** Composes the Pi device and keeps it reconciled until stopped. */
export function startServe(options: ServeOptions): ServeHandle {
  const now = options.now ?? Date.now
  const log = options.log ?? ((line: string) => console.error(stampServeLine(line, now)))
  // Without an explicit port the Pi device takes 3210 when it is free and another loopback port
  // otherwise, so serve never collides with the desktop app or another serve on this machine.
  let hostPort = (): number => options.port ?? PI_HOST_DEFAULT_PORT
  const startedAt = new Date(now()).toISOString()
  const stopRequestId = process.platform === 'win32' ? randomUUID() : undefined
  const displayName = options.displayName ?? hostname()
  let lastLine = serveStatusLine('starting')
  let direct: DirectService | undefined
  let devRuntime: HeadlessDevRuntime | undefined
  if (options.startDevRuntime && !options.listen)
    throw new Error('the headless Dev Runtime needs a direct listener')
  // A refreshed session the secret store failed to keep. The cloud rotated the credential, so the
  // stored one is dead: serve runs on this one, and saves it again on each session check.
  let unsaved: DesktopSession | undefined
  const currentSession = (): DesktopSession | undefined =>
    unsaved && Date.parse(unsaved.expiresAt) > now() && !cliSignInReplaced(options.store, unsaved)
      ? unsaved
      : liveCliSession(options.store, now())
  // A background step that fails is logged and retried on its next round; it never ends serve
  // (Bun exits on an unhandled rejection).
  const background = (what: string, step: () => unknown) => {
    try {
      void Promise.resolve(step()).catch((error: unknown) =>
        log(`${what} failed: ${(error as Error)?.message}; retrying`)
      )
    } catch (error) {
      log(`${what} failed: ${(error as Error)?.message}; retrying`)
    }
  }
  // The operator's choices, read again each time so a change takes effect without a restart. A file
  // that stops being readable never unpairs a running serve: the last choices stand.
  let choices: CliConfig = {}
  let choicesError: string | undefined
  const readChoices = (): CliConfig => {
    try {
      choices = readCliConfig(options.dataDir)
      choicesError = undefined
    } catch (error) {
      const message = (error as Error).message
      if (message !== choicesError) log(`${message}; keeping the choices from before`)
      choicesError = message
    }
    return choices
  }
  // This tells status reporting which Pi host is expected, independently of direct Dev pairing.
  const wantsHostedPairing = () => {
    try {
      const workspaceId = readChoices().workspaceId
      return !!(currentSession() && workspaceId && WORKSPACE_UUID.test(workspaceId))
    } catch {
      return false
    }
  }
  // Set once stop begins: the host exiting under it is the stop itself, not a host that is not
  // ready yet, so nothing but the final `stopped` is reported from then on.
  let stopping = false
  let reported: readonly [status: string, reason?: string] = ['starting']
  const roamStanding = (): string | undefined => {
    const status = roam?.status()
    if (!status || (!status.on && status.state === 'off')) return undefined
    return status.code ? `${status.state} (${status.code})` : status.state
  }
  let reportedRoam: string | undefined
  const report = (status: string, reason?: string) => {
    if (stopping && status !== 'stopped') return
    reported = [status, reason]
    reportedRoam = status === 'stopped' ? undefined : roamStanding()
    const relayAdmission = manager.relayAdmission()
    const hostLine = serveStatusLine(
      status,
      relayAdmission === 'paired'
        ? 'relay'
        : wantsHostedPairing()
          ? 'workspace_unavailable'
          : 'this_machine',
      reason
    )
    const line =
      relayAdmission === 'update_required'
        ? `${serveStatusLine('pairing_update_required')} ${status === 'running' ? 'The Pi agent is still running locally.' : hostLine}`
        : relayAdmission === 'revoked'
          ? revokedServeLine(status, hostLine, reason)
          : hostLine
    const changed = line !== lastLine
    lastLine = line
    try {
      const record: CliServeStatus = {
        pid: process.pid,
        status,
        relayAdmission,
        workspaceId: readChoices().workspaceId ?? null,
        hostPort: hostPort(),
        ...(reason ? { reason } : {}),
        ...(direct ? { listening: direct.routes } : {}),
        ...(devRuntime ? { devRuntime: 'headless' } : {}),
        ...(reportedRoam ? { roam: reportedRoam } : {}),
        ...(stopRequestId ? { stopRequestId } : {}),
        version: options.softwareVersion,
        startedAt,
        updatedAt: new Date(now()).toISOString(),
      }
      writeServeStatus(options.dataDir, record)
    } catch (error) {
      log(`could not record the serve status: ${(error as Error)?.message}`)
    }
    if (changed) log(line)
  }

  const roam = options.startRoam?.(log)
  const manager = createPiDeviceManager({
    dataDir: options.dataDir,
    cloudOrigin: options.cloudOrigin,
    shellOrigin: CLI_SHELL_ORIGIN,
    credentialStore: options.store,
    bundle: options.bundle,
    readSession: () => currentSession() ?? null,
    currentWorkspaceId: () => readChoices().workspaceId,
    displayName,
    // A headless machine is a VPS to the decision layer, whatever its operating system.
    machine: 'vps',
    // Read on each reconcile, so `adea sync on` or `adea sync off` takes effect without a restart.
    deviceSync: () => cliDeviceSync(readChoices()),
    onSyncedCopyDeleted: () => {
      const { sync: _off, ...kept } = readCliConfig(options.dataDir)
      writeCliConfig(options.dataDir, kept)
      log(
        'the synced copy was deleted on another device, so sync is off here. Files on this machine are not touched. To start a new copy, run adea sync on again'
      )
      return 'off'
    },
    now,
    platform: `${process.platform}-${process.arch}`,
    softwareVersion: options.softwareVersion,
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.runtime ? { runtime: options.runtime } : {}),
    onStatus: report,
    onEnrollment: (enrollment) =>
      log(
        enrollment.state === 'enrolled'
          ? 'this machine is approved for the workspace'
          : `waiting for approval of this machine (code ${enrollment.code}, expires ${enrollment.expiresAt}). ${piRelayApproversLine(enrollment.approvers, { recovery: false })} On a machine running ADEA Server, run adea sessions approve ${enrollment.code} there.`
      ),
    confirmRelaySession: createOperatorApproval({ dataDir: options.dataDir, log }),
    // Dev work this account's machines, browsers and phones ask for through the relay (adea#407),
    // once the operator allowed that session to run work here.
    ...(options.startDevRuntime ? { peerDevHost: () => devRuntime?.dispatchAccount } : {}),
    // The turns of the workspace this machine serves, on the keys its operator saved here.
    ...(roam
      ? {
          signedInRoam: {
            // It starts by itself once a key is saved.
            begin: () => {},
            starting: () => ['installing', 'starting'].includes(roam.status().state),
            // Whoever else may read its answers is on its keyring.
            shared: () => undefined,
            paid: () => false,
            turns: (workspaceId: string) =>
              createRoamTurns({
                dir: join(options.dataDir, 'roam-relay', 'runs', workspaceId),
                session: () => roam.session(),
                current: () => workspaceId,
                members: true,
                log,
              }),
            started: () => {},
          },
        }
      : {}),
    onApprovalRound: approvalRoundLog(log),
    fetchImpl: options.fetchImpl,
    start: {
      ...options.start,
      approvals: keepRelaySessions({
        dataDir: options.dataDir,
        log,
        ...(options.start?.approvals ? { answer: options.start.approvals } : {}),
      }),
    },
  })
  hostPort = manager.hostPort
  const reverseApproval = createOperatorApproval({
    dataDir: options.dataDir,
    log,
    announce: (prompt) =>
      `"${prompt.label}" offers to let this machine control it. Approve only if that machine ` +
      `lists this machine with code ${prompt.deviceFingerprint} and session code ${prompt.sessionFingerprint}: ` +
      `adea sessions approve ${prompt.sessionFingerprint}   (or: adea sessions deny ${prompt.sessionFingerprint})`,
  })
  const devPairing = options.startDevRuntime
    ? (() => {
        const seed = loadPiDeviceSeed(options.store)
        const identity = derivePiDeviceIdentity(seed)
        return { identity, pairing: deriveLocalPiDevicePairing(seed, identity) }
      })()
    : undefined
  if (options.listen) {
    try {
      direct = startDirectService({
        dataDir: options.dataDir,
        scope: options.listen,
        host: () => manager.localHost(),
        ...(devPairing ? { devPairing } : {}),
        log,
        softwareVersion: options.softwareVersion,
        ...(options.startDevRuntime
          ? {
              peerDev: async (request, caller) =>
                devRuntime
                  ? devRuntime.dispatch(request, caller)
                  : { status: 503, body: { code: 'PEER_DEV_HOST_OFFLINE' } },
            }
          : {}),
        // A paired machine offers to be controlled from here too: the operator decides, as for
        // a session, and approving pairs this machine to it (adea#313, both ways).
        confirmReverse: (offer) =>
          reverseApproval({
            requestId: offer.code,
            kind: 'device',
            memberName: 'You',
            isSelf: true,
            access: 'commands',
            label: offer.label,
            sessionFingerprint: offer.code,
            deviceFingerprint: offer.machineCode,
            requestedAt: offer.requestedAt,
          }),
        linkBack: async (offer) => {
          await createDeviceDirectMachines(options.dataDir, options.store).pairBack(offer)
        },
      })
      devRuntime = options.startDevRuntime?.(log, roam ?? { session: () => undefined })
    } catch (error) {
      direct?.stop()
      void roam?.stop()
      void manager.stop()
      throw error
    }
    if (wantsHostedPairing() && !devPairing)
      log(
        'This machine serves an account workspace. Start serve with --dev-runtime to enable direct Dev pairing.'
      )
  }

  // The machine code is the fingerprint of the key a pairing proves; worked out once per key.
  let advertisedKey: string | undefined
  let advertisedCode: string | undefined
  const advertCode = (): string | undefined => {
    const key =
      devPairing?.pairing.relay.primarySigningPublicKey ??
      manager.localHost()?.pairing.relay.primarySigningPublicKey
    if (!key) return undefined
    if (key !== advertisedKey) {
      advertisedKey = key
      advertisedCode = undefined
      void piRelayKeyFingerprint(key).then(
        (code) => {
          if (advertisedKey === key) advertisedCode = code
        },
        () => undefined
      )
    }
    return advertisedCode
  }
  let advertiser: LanAdvertiser | undefined
  if (options.advertise && direct) {
    const routes = direct.routes.filter((route) =>
      isLanAddress(route.slice(0, route.lastIndexOf(':')).replace(/^\[|\]$/g, ''))
    )
    const describe = (): LanAdvert | undefined => {
      const machineCode = advertCode()
      if (!machineCode || (!devPairing && wantsHostedPairing()) || routes.length === 0)
        return undefined
      const os = advertOs()
      return { label: displayName.slice(0, 63), machineCode, ...(os ? { os } : {}), routes }
    }
    if (routes.length === 0) log('--advertise needs a LAN address to advertise; use --listen=lan')
    else
      void (options.startAdvertiser ?? startLanAdvertiser)({ describe })
        .then((started) => {
          if (stopping) void started.stop()
          else advertiser = started
          log('advertising this machine to ADEA apps on the LAN (mDNS); pairing still needs a code')
        })
        .catch((error: unknown) =>
          log(
            `could not advertise on the LAN (${(error as Error)?.message ?? 'mDNS unavailable'}); pair with adea pair instead`
          )
        )
  }

  const refreshSession = async () => {
    let result: Awaited<ReturnType<typeof refreshCliSession>>
    try {
      result = await refreshCliSession({
        cloudOrigin: options.cloudOrigin,
        store: options.store,
        broker: createCliSessionBroker(options.cloudOrigin, options.fetchImpl, options.store),
        ...(unsaved ? { session: unsaved } : {}),
      })
      unsaved = undefined
    } catch (error) {
      if (!(error instanceof CliSessionNotSavedError)) throw error
      unsaved = error.session
      log(`${error.message}; serving on it and saving it again within the hour`)
      return 'refreshed'
    }
    if (result === 'refused') log('the cloud refused to refresh the session; run adea login')
    return result
  }
  // The session is refreshed once it is SESSION_REFRESH_MS old, judged from its expiry rather than
  // from this process's start: a service restarted more often than that still refreshes, instead
  // of running the session out and signing itself out.
  const checkSession = async () => {
    // `adea logout` or `adea login` since: the operator's own change is never written over.
    if (unsaved && cliSignInReplaced(uncachedSecretStore(options.store), unsaved))
      unsaved = undefined
    if (unsaved) {
      try {
        saveCliSession(options.store, unsaved)
        unsaved = undefined
        log('the refreshed session is saved')
      } catch {
        /* still unsaved: kept in memory and tried again on the next check */
      }
    }
    const session = currentSession()
    if (!session || Date.parse(session.expiresAt) - now() > SESSION_TTL_MS - SESSION_REFRESH_MS)
      return
    let result = await refreshSession()
    for (const delay of options.refreshRetryMs ?? REFRESH_RETRY_MS) {
      if (result !== 'offline' || stopping) break
      await new Promise<void>((resolve) => setTimeout(resolve, delay).unref())
      if (stopping) return
      result = await refreshSession()
    }
    if (result === 'refreshed') await manager.reconcile()
  }

  /** One turn for `adea run`, which waits for its answer. */
  const answerRun = async () => {
    const asked = takeRunRequest(options.dataDir, RUN_FRESH_MS, now)
    if (!asked) return
    const session = roam?.session()
    const answer = session
      ? await runInRoam(session, asked.prompt)
      : { code: roamStanding() ?? 'no_provider_key' }
    writeRunAnswer(options.dataDir, asked.requestId, answer)
  }

  report('starting')
  const timers: Timer[] = [
    setInterval(() => background('reconcile', () => manager.reconcile()), SERVE_RECONCILE_MS),
    setInterval(() => background('session refresh', checkSession), SESSION_CHECK_MS),
    // `adea status` says how Pi Roam stands without waiting for the next reconcile.
    setInterval(() => {
      if (roamStanding() !== reportedRoam) report(...reported)
    }, ROAM_STATUS_MS),
    setInterval(() => background('adea run', answerRun), RUN_POLL_MS),
  ]
  background('reconcile', () => manager.reconcile())
  background('session refresh', checkSession)

  return {
    ...(stopRequestId
      ? { stopRequested: () => isServeStopRequested(options.dataDir, stopRequestId) }
      : {}),
    reconcile: () => manager.reconcile(),
    refreshSession,
    async stop() {
      stopping = true
      for (const timer of timers) clearInterval(timer)
      direct?.stop()
      // The Dev Runtime waits for its requests, and one may be waiting for a run that ends with Roam.
      const cleanup = await Promise.allSettled([
        advertiser?.stop(),
        roam?.stop(),
        devRuntime?.stop(),
      ])
      const stopped = await manager.stop()
      if (stopped) report('stopped')
      for (const result of cleanup)
        if (result.status === 'rejected')
          log(`serve cleanup failed: ${(result.reason as Error).message}`)
      return stopped && cleanup.every((result) => result.status === 'fulfilled')
    },
  }
}

/** The OS an advert names, in the words the picker shows. */
function advertOs(): LanAdvert['os'] {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'linux') return 'linux'
  return undefined
}

const WORKSPACE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * Whether the running agent is paired with a workspace and so reachable through the relay, or
 * serves only this machine, with or without a selected hosted workspace.
 */
export type ServeReach = 'relay' | 'this_machine' | 'workspace_unavailable'

/**
 * What serve says once Adea revoked this machine. The Pi agent goes on for this machine only, so
 * the moment it restarts as a local host is said as that, not as a slow first start or a damaged
 * store; a host that names why it cannot start still says so.
 */
export function revokedServeLine(status: string, hostLine: string, reason?: string): string {
  const detail =
    status === 'running'
      ? 'Its Pi agent still runs for this machine only, and its data is kept.'
      : status === 'starting' ||
          status === 'host_starting' ||
          (status === 'host_not_ready' && !reason)
        ? 'Its Pi agent is restarting for this machine only, and its data is kept.'
        : hostLine
  return `${serveStatusLine('pairing_revoked')} ${detail}`
}

/** One line per status change, saying what the operator can do about it. */
export function serveStatusLine(
  status: string,
  reach: ServeReach = 'relay',
  reason?: string
): string {
  switch (status) {
    case 'starting':
      return 'starting this machine’s Pi agent'
    case 'running':
      return reach === 'relay'
        ? 'this machine’s Pi agent is running and paired; it is reachable through the relay'
        : reach === 'workspace_unavailable'
          ? 'this machine’s Pi agent is running for this machine only; it could not pair with the workspace relay'
          : 'this machine’s Pi agent is running for this machine only; nothing can reach it through the relay until you sign in with adea login and choose a workspace with adea workspace use <id>'
    case 'host_starting':
      return reach === 'relay'
        ? 'paired; waiting for this machine’s Pi host to report ready'
        : reach === 'workspace_unavailable'
          ? 'waiting for this machine’s Pi host to report ready (not paired with the workspace relay)'
          : 'waiting for this machine’s Pi host to report ready (not connected to an account)'
    case 'host_not_ready':
      // The host named what keeps it from starting: that, not a guess at a damaged store. A held
      // store is found by the shell before any host starts, so the Pi host log has nothing on it;
      // every other reason is a line in that log (the host's own, or the shell's inspection).
      if (reason === 'PI_HOST_PORT_IN_USE')
        return 'not serving yet: this machine’s Pi host cannot start (PI_HOST_PORT_IN_USE): another process, often another adea serve on this machine, holds its port. Stop that one, or run adea serve --port <n> with a free port. Requests are refused until it is ready'
      if (reason)
        return `not serving yet: this machine’s Pi host cannot start (${reason}); serve retries it each round${reason.startsWith('PI_HOST_STORE_HELD') ? '' : ', and the Pi host log beside its store has the detail'}. Requests are refused until it is ready`
      // Also a first start slower than the 30 s ready timeout (an emulated or small VPS); the host
      // keeps being probed, so the line leads with that rather than a damaged store.
      return 'not serving yet: this machine’s Pi host has not reported ready; a first start on a slow machine can take a few minutes, and if it never does its store may be damaged. Requests are refused until it is ready'
    case 'host_owner_record_malformed':
      return 'not serving: this machine’s Pi host store has an owner record that does not parse (PI_HOST_OWNER_RECORD_MALFORMED). It is never removed automatically: delete <data dir>/components/pi-host/<workspace>.owner.json (the Pi host log names the exact path) and serve starts the host on its next round'
    case 'idle':
      return 'not serving: sign in with adea login and choose a workspace with adea workspace use <id>'
    case 'stopped':
      return 'stopped'
    case 'no_bundle':
      return 'not serving: this install has no verified Pi host bundle'
    case 'insecure_cloud':
      return 'not serving: the cloud origin is not https'
    case 'credential_store_unavailable':
      return 'not serving: the secret store could not hold this machine’s key'
    case 'relay_primary_changed':
      return 'not serving: the workspace key changed since this machine paired; re-pair deliberately'
    case 'relay_pin_unreadable':
      return 'not serving: the secret store could not read the workspace key this machine trusts; the key did not change. Unlock the store; serve retries each round'
    case 'relay_pin_not_saved':
      return 'not serving: the secret store did not keep the workspace key this machine trusts; the key did not change. Serve retries each round'
    case 'pairing_revoked':
      return 'this machine was revoked from the workspace: nothing reaches it through the relay.'
    case 'pairing_update_required':
      return 'This ADEA version is too old for the workspace. Run adea update, then restart adea serve, or run adea service install again if you use a service.'
    default:
      return status
  }
}

/** What `adea sync on` turned on for this machine, or none. */
export function cliDeviceSync(config: CliConfig): PiSyncKinds | undefined {
  const on = config.sync
  if (!on?.length) return undefined
  return {
    chats: on.includes('chats'),
    agents: false,
    artifacts: on.includes('artifacts'),
  }
}
