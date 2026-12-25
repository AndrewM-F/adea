import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { createDevRuntimeHost } from '../dev-runtime'
import { createOwnerApprovalVerifier } from '../dev-runtime/authority'
import { createChannelAuthority } from '../dev-runtime/channel/authority'
import {
  createCloudIdentityVerifier,
  createDesktopIdentityAuthority,
} from '../dev-runtime/channel/identity'
import { createChannelGateway } from '../dev-runtime/channel/server'
import { harnessFamilySpecs } from '../dev-runtime/discovery/families'
import { createLocalExecutableDiscoverySource } from '../dev-runtime/discovery/source'
import { createStdioAcpDriver } from '../dev-runtime/harness/acp-stdio-driver'
import {
  createClaudeStreamDriver,
  createFamilyDriver,
} from '../dev-runtime/harness/claude-stream-driver'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { dataDirCoreSessionName } from '../desktop-profile'
import { createAppCoreHost } from '../herdr-core'
import type { PeerDevHost } from '../pi-device/direct-dev'
import type { RoamHostStatus } from '../../../../../packages/types/src/roam/host'
import { windowsOwnerAcl } from '../windows-owner-acl'
import { startHeadlessRoam } from './roam'
import { CLI_SHELL_ORIGIN } from './sign-in'

export type HeadlessDevRuntime = Readonly<{
  /** Dev requests of directly paired machines. */
  dispatch: PeerDevHost
  /** Dev requests of the account's own machines, browsers and phones, over the relay. */
  dispatchAccount: PeerDevHost
  /** How Pi Roam stands here (`adea roam on`). */
  roamStatus?: () => RoamHostStatus
  stop(): Promise<void>
}>

function headlessCoreEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  sessionName: string
) {
  if (
    (process.platform !== 'linux' && process.platform !== 'darwin') ||
    env.XDG_RUNTIME_DIR ||
    env.HC_SOCKET
  )
    return env
  const uid = process.getuid!()
  if (statSync(`/run/user/${uid}`, { throwIfNoEntry: false })?.isDirectory()) return env

  // With no login runtime, pinned Herdr Core places sockets in its session state directory.
  // Include the eight-hex-digit holder suffix in the Unix socket length check.
  const stateHome = env.XDG_STATE_HOME || join(env.HOME || '/', '.local', 'state')
  const holder = join(stateHome, 'herdr-core', sessionName, `${sessionName}.holder.00000000.sock`)
  const socketLimit = process.platform === 'linux' ? 107 : 103
  if (Buffer.byteLength(holder) <= socketLimit) return env

  const runtimeDir = `/tmp/adea-herdr-${uid}`
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  const info = lstatSync(runtimeDir)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700)
    throw new Error('the Herdr Core socket directory must be owner-only')
  return { ...env, XDG_RUNTIME_DIR: runtimeDir }
}

/** Composes the same host as the desktop, under the server's durable guest identity. */
export function startHeadlessDevRuntime(input: {
  serveDataDir: string
  entryDir: string
  cloudOrigin: string
  credentialStore: VaultKeyStore
  env: Readonly<Record<string, string | undefined>>
  log: (line: string) => void
}): HeadlessDevRuntime {
  // The serve lock serializes writers. This child directory keeps desktop and
  // server Dev state separate even when they share the direct-pair grant store.
  const dataDir = join(realpathSync.native(input.serveDataDir), 'dev-host')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dataDir).isDirectory())
    throw new Error('the headless Dev Runtime root must be a directory')
  if (process.platform === 'win32') windowsOwnerAcl().restrict(dataDir, 'directory')
  else chmodSync(dataDir, 0o700)
  const identity = createDesktopIdentityAuthority({
    dataDir,
    verifier: createCloudIdentityVerifier({
      cloudOrigin: input.cloudOrigin,
      shellOrigin: CLI_SHELL_ORIGIN,
    }),
    readSession: () => null,
  })
  const scope = identity.currentScope()
  identity.assertLocalNodeEligible()

  // This gateway registers stream providers in memory. No listener or desktop
  // invoke surface is mounted. The signed, admitted peer request is the entry.
  const authority = createChannelAuthority({
    shellHost: new URL(CLI_SHELL_ORIGIN).host,
    shellOrigin: CLI_SHELL_ORIGIN,
    authorizeCommand(command) {
      identity.assertCommandScope(command.scope)
      identity.assertLocalNodeEligible()
    },
  })
  const gateway = createChannelGateway({
    authority,
    shellOrigin: CLI_SHELL_ORIGIN,
    invoke: () => ({ ok: false, error: 'desktop bridge is unavailable in adea serve' }),
  })
  const sessionName = dataDirCoreSessionName(dataDir)
  const core = createAppCoreHost({
    entryDir: input.entryDir,
    bundledDir: join(input.entryDir, 'herdr-core'),
    sessionName,
    env: headlessCoreEnvironment(input.env, sessionName),
  })
  const unsubscribe = core.onState((state) => {
    if (state.status === 'ready' || state.status === 'unavailable')
      input.log(
        `Dev Runtime Herdr Core: ${state.status === 'ready' ? state.version : state.message}`
      )
  })
  let roam: ReturnType<typeof startHeadlessRoam> | undefined
  try {
    const host = createDevRuntimeHost({
      roam: () => roam?.session(),
      authority,
      gateway,
      identity,
      scope,
      core,
      dataDir,
      serveDataDir: input.serveDataDir,
      peerDevBridge: false,
      accountGrantsDir: input.serveDataDir,
      sshMachines: false,
      approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
      credentialStore: input.credentialStore,
      runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
      discoverySources: [
        createLocalExecutableDiscoverySource({ specs: harnessFamilySpecs, env: input.env }),
      ],
      acpDriver: createFamilyDriver(
        { 'claude-code': createClaudeStreamDriver() },
        createStdioAcpDriver()
      ),
    })
    const peer = host.directPeerDev
    const account = host.accountPeerDev
    if (!peer || !account) {
      host.dispose()
      throw new Error('the headless Dev Runtime could not register peer execution')
    }
    const running = (roam = startHeadlessRoam({
      dataDir,
      serveDataDir: input.serveDataDir,
      entryDir: input.entryDir,
      identity,
      credentialStore: input.credentialStore,
      log: input.log,
    }))
    const inFlight = new Set<Promise<unknown>>()
    let stopping: Promise<void> | undefined
    const tracked =
      (run: PeerDevHost): PeerDevHost =>
      async (request, caller) => {
        if (stopping) return { status: 503, body: { code: 'PEER_DEV_HOST_OFFLINE' } }
        const operation = run(request, caller)
        inFlight.add(operation)
        try {
          return await operation
        } finally {
          inFlight.delete(operation)
        }
      }
    return {
      dispatch: tracked(peer),
      dispatchAccount: tracked(account),
      roamStatus: running.status,
      stop() {
        // Roam ends first: a request may be waiting for one of its runs.
        stopping ??= Promise.allSettled([running.stop(), ...inFlight]).then(() => {
          try {
            host.dispose()
          } finally {
            unsubscribe()
            core.close()
          }
        })
        return stopping
      },
    }
  } catch (error) {
    unsubscribe()
    core.close()
    throw error
  }
}
