// Starts this machine's cloud sync for the paired workspace: the device's relay signing key
// signs requests and entries, the keyring verified from the pinned genesis device checks every
// author, and the content keys are unwrapped from the wraps a manager device made for this one.
// The keyring's first manager writes checkpoints and rewraps; any other device only reads them.
import { hostname } from 'node:os'

import {
  keyringManagers,
  relaySigningKeyPairFromSeed,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import type { SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync } from '@adea-ai/api-client/device-sync'
import {
  authorsFromKeyring,
  createSyncedLibrary,
  type SyncedLibrary,
} from '@adea-ai/api-client/synced-library'
import { cloudFetch } from '../../cloud-fetch'
import type { PiDeviceLocalHost } from '../local-credentials'
import { desktopHeaders, requestRelayDeviceApproval, type KeyringInput } from '../relay-keyring'
import { keptSyncContentKeys, piSyncWrapsPath, syncContentKeys } from './content-keys'
import { codeOf, createPiSyncEngine, type PiSyncEngineOptions } from './engine'
import { syncKeyring } from './keyring'
import {
  createPiSyncPublisher,
  defaultPiSyncArtifactsRoot,
  piSyncPublishStatePath,
} from './publish'
import { harnessSyncSessions, type HarnessSessionAccess } from './harness-sessions'
import type { RoamHistoryAccess } from '../roam-history'
import { roamSyncSessions } from './roam-sessions'
import { createPiSyncRewrapper, piSyncHeadsPath } from './rewrap'
import {
  checkpointReadersCurrent,
  createPiSyncCheckpointer,
  piSyncCheckpointsEnabled,
  piSyncCheckpointReaderVersion,
  piSyncCheckpointViewPath,
  type PiSyncRuntimeNode,
} from './checkpoint'
import { piHostSyncSessions } from './sessions'
import { openPiSyncOutbox, piSyncOutboxPath, type PiSyncOutbox } from './outbox'
import { createPiSyncLibrarySource, piSyncLibraryStatePath } from './library-state'
import { piSyncStatePath } from './state'
import type { PiDeviceSyncHandle, PiSyncKinds } from './surface'

export type { PiDeviceSyncHandle } from './surface'

export type PiDeviceSyncInput = KeyringInput &
  Readonly<{
    dataDir: string
    /** What the person turned on; nothing else is read for sync or sent. */
    kinds: PiSyncKinds
    /** The host owns enrollment while syncing runs alongside it. */
    enrollment?: () => Readonly<{ code: string; expiresAt: string; denied?: true }> | undefined
    /** This machine's Pi host, whose sessions become synced session history. */
    piHost?: () => PiDeviceLocalHost | undefined
    /** The Dev runtime's harness sessions (Claude Code, Codex), also synced as session history. */
    harness?: () => HarnessSessionAccess | undefined
    /** This machine's Pi Roam chats, once Roam was set up; also synced as session history. */
    roam?: () => RoamHistoryAccess | undefined
    /** The artifacts folder; `~/Adea/Artifacts` unless given. */
    artifactsRoot?: string
    log?: (code: string) => void
    engine?: Partial<Pick<PiSyncEngineOptions, 'intervalMs' | 'now'>>
    /** Where `ADEA_SYNC_CHECKPOINTS` is read; the process environment unless given. */
    environment?: Readonly<Record<string, string | undefined>>
  }>

/** The workspace's machines as Adea lists them: what the checkpoint rollout gate reads. */
async function runtimeNodes(input: PiDeviceSyncInput): Promise<PiSyncRuntimeNode[]> {
  const response = await cloudFetch(input.fetchImpl)(
    `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/runtime-nodes`,
    { method: 'GET', headers: desktopHeaders(input) }
  )
  if (!response.ok) throw new Error('SYNC_RUNTIME_NODES_UNAVAILABLE')
  const body = (await response.json().catch(() => null)) as { nodes?: unknown } | null
  if (!Array.isArray(body?.nodes)) throw new Error('SYNC_RUNTIME_NODES_UNAVAILABLE')
  return (body.nodes as Array<Record<string, unknown>>).flatMap((node) =>
    typeof node?.softwareVersion === 'string' &&
    typeof node.controlPlaneRuntimeNodeRefId === 'string' &&
    node.pairingState === 'paired'
      ? [
          {
            controlPlaneRuntimeNodeRefId: node.controlPlaneRuntimeNodeRefId,
            softwareVersion: node.softwareVersion,
          },
        ]
      : []
  )
}

export function startPiDeviceSync(input: PiDeviceSyncInput): PiDeviceSyncHandle {
  const log = input.log ?? ((code: string) => console.warn(`[pi-sync] ${code}`))
  let engine: ReturnType<typeof createPiSyncEngine> | undefined
  let outbox: PiSyncOutbox | undefined
  let library: SyncedLibrary | undefined
  let librarySource: ReturnType<typeof createPiSyncLibrarySource> | undefined
  let stopped = false
  const headers = () => desktopHeaders(input)
  void (async () => {
    const signingKey = await relaySigningKeyPairFromSeed(
      'device',
      input.identity.relaySecrets.signingSeed
    )
    const keyring = syncKeyring(input)
    const keysInput = {
      cloudOrigin: input.cloudOrigin,
      workspaceId: input.workspaceId,
      pairing: input.pairing,
      identity: input.identity,
      recipientKeyId: signingKey.keyId,
      keyringStatePath: input.statePath,
      headers,
      wrapsPath: piSyncWrapsPath(input.dataDir, input.pairing.controlPlaneWorkspaceId),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    }
    const contentKeys = syncContentKeys(keysInput)
    // Opens this device's own queue and index when the relay will not serve its wraps; never seals.
    const keptContentKeys = keptSyncContentKeys(keysInput)
    outbox = openPiSyncOutbox(
      piSyncOutboxPath(input.dataDir, input.pairing.controlPlaneWorkspaceId)
    )
    const syncClient = (hlc?: SyncHlc, queue?: PiSyncOutbox, readKeyring = keyring) =>
      createDeviceSync({
        ...(queue ? { outbox: queue } : {}),
        fetch: cloudFetch(input.fetchImpl),
        baseUrl: `${input.cloudOrigin}/api`,
        authHeaders: headers,
        workspaceId: input.workspaceId,
        controlPlaneWorkspaceId: input.pairing.controlPlaneWorkspaceId,
        signingKey: () => signingKey,
        keyring: readKeyring,
        contentKeys,
        ...(keptContentKeys ? { keptContentKeys } : {}),
        ...(hlc ? { hlc } : {}),
      })
    if (stopped) return
    // Synced items open from the same log with this device's own key, whether or not a
    // round is running; the renderer is only ever handed ids and what it may draw. What the library
    // opened is kept, so a launch opens only what was appended since.
    librarySource = createPiSyncLibrarySource({
      statePath: piSyncLibraryStatePath(input.dataDir, input.pairing.controlPlaneWorkspaceId),
      binding: {
        controlPlaneWorkspaceId: input.pairing.controlPlaneWorkspaceId,
        selfKeyId: signingKey.keyId,
      },
      keyring,
      client: (readKeyring) => syncClient(undefined, undefined, readKeyring),
      log,
    })
    library = createSyncedLibrary(librarySource, {
      authors: async () => authorsFromKeyring(await keyring()),
      selfKeyId: async () => signingKey.keyId,
    })
    // The device that writes checkpoints and rewraps: the first manager of the current keyring, so
    // exactly one device does, and another takes over when it stops managing.
    const coordinator = async () => {
      const current = await keyring().catch(() => undefined)
      return current !== undefined && keyringManagers(current)[0]?.signingKeyId === signingKey.keyId
    }
    // The client of the engine's current round, which the checkpoint writer uses too.
    let roundClient: ReturnType<typeof syncClient> | undefined
    const checkpointer = createPiSyncCheckpointer({
      statePath: piSyncCheckpointViewPath(input.dataDir, input.pairing.controlPlaneWorkspaceId),
      controlPlaneWorkspaceId: input.pairing.controlPlaneWorkspaceId,
      keyId: signingKey.keyId,
      enabled: () => piSyncCheckpointsEnabled(input.environment),
      readersCurrent: async () => {
        const readerVersion = piSyncCheckpointReaderVersion(input.environment)
        return (
          readerVersion !== undefined &&
          checkpointReadersCurrent(await keyring(), await runtimeNodes(input), readerVersion)
        )
      },
      log,
    })
    const rewrapper = createPiSyncRewrapper({
      statePath: piSyncHeadsPath(input.dataDir, input.pairing.controlPlaneWorkspaceId),
      log,
    })
    engine = createPiSyncEngine({
      ...input.engine,
      statePath: piSyncStatePath(input.dataDir, input.pairing.controlPlaneWorkspaceId),
      log,
      requestApproval: async () => {
        if (input.enrollment) {
          const pending = input.enrollment()
          return pending && !pending.denied && Date.parse(pending.expiresAt) > Date.now()
            ? { fingerprint: pending.code, expiresAt: pending.expiresAt }
            : 'refused'
        }
        const asked = await requestRelayDeviceApproval({ ...input, label: hostname() })
        return typeof asked === 'string'
          ? asked
          : asked.denied
            ? 'refused'
            : { fingerprint: asked.fingerprint, expiresAt: asked.expiresAt }
      },
      // Only the engine writes, so only its client delivers the queue.
      client: (hlc) => (roundClient = syncClient(hlc, outbox)),
      publisher: createPiSyncPublisher({
        statePath: piSyncPublishStatePath(input.dataDir, input.pairing.controlPlaneWorkspaceId),
        sessions: [
          ...(input.kinds.chats && input.piHost
            ? [
                piHostSyncSessions({
                  controlPlaneWorkspaceId: input.pairing.controlPlaneWorkspaceId,
                  host: input.piHost,
                }),
              ]
            : []),
          ...(input.kinds.agents && input.harness
            ? [harnessSyncSessions({ workspaceId: input.workspaceId, harness: input.harness })]
            : []),
          ...(input.kinds.chats && input.roam
            ? [roamSyncSessions({ workspaceId: input.workspaceId, roam: input.roam })]
            : []),
        ],
        ...(input.kinds.artifacts
          ? { artifactsRoot: input.artifactsRoot ?? defaultPiSyncArtifactsRoot() }
          : {}),
        log,
      }),
      // Every device follows the heads; the coordinator rewraps them after each rotation.
      rewrapper: {
        observe: rewrapper.observe,
        rewrap: async (sync) => ((await coordinator()) ? rewrapper.rewrap(sync) : false),
      },
      // Off unless `ADEA_SYNC_CHECKPOINTS=on`, and then only while every device reads checkpoints.
      checkpointer: {
        observe: checkpointer.observe,
        write: async (sync) => {
          if (roundClient && sync === roundClient && (await coordinator()))
            await checkpointer.write(roundClient)
        },
      },
    })
    engine.start()
  })().catch((error: unknown) => log(codeOf(error)))
  return {
    stop() {
      stopped = true
      engine?.stop()
      // What the library read since its last save is kept now rather than read again next launch.
      void librarySource?.flush().catch((error: unknown) => log(codeOf(error)))
      // The queue stays open: a round still running may yet record a delivery in it.
    },
    status: () => engine?.status() ?? { state: stopped ? 'stopped' : 'starting' },
    wake: () => engine?.wake(),
    usage: async () => engine?.usage(),
    synced: () => library,
    async syncNow() {
      if (!engine) return { state: stopped ? 'stopped' : 'starting' }
      await engine.syncOnce()
      return engine.status()
    },
  }
}
