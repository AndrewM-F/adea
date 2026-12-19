// Wires this machine's conversation store to its device identity and its running Pi host.
import { join } from 'node:path'

import type { ActivityEvent } from '@adea-ai/dev-view/chat/notifications'
import type { Project } from '../../../../../packages/types/src/dev-runtime'
import type { DesktopAuthKeychainPort } from '../desktop-auth-store'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from '../pi-device/identity'
import { deriveLocalPiDevicePairing } from '../pi-device/local-pairing'
import type { MachineProviderKeys } from '../pi-device/machine-provider-keys'
import type { PiDeviceLocalHost, PiHostControl } from '../pi-device/local-credentials'
import type { DirectMachines } from '../pi-device/direct-machines'
import type { DeviceHomeHistory } from './home-backup'
import { directLeadHost } from './direct-host'
import type { LocalHostTarget } from './host-session'
import type { ExternalAgentCloud } from './external-agents'
import { createLocalAgent, type LocalContentScope } from './service'
import type { LocalProjectAuthorization } from './projects'
import type { ProjectConversationAuthorization } from './project-conversations'
import { openLocalAgentStore, type LocalAgentStore } from './store'

/** The keychain service each external agent link's reply key and webhook key are kept under. */
const EXTERNAL_AGENT_SECRETS_SERVICE = 'com.adea.desktop.external-agents'

/** Where the personal workspace's conversations live on this machine. */
const localAgentStorePath = (dataDir: string) =>
  join(dataDir, 'local-agent', 'conversations.sqlite')

/**
 * The conversation store of this machine's Agent view. The seal scope comes from the device seed
 * alone, so conversations open the same whether the Pi host runs on the device-local pairing or on
 * a signed-in one, and whether or not it is up yet.
 */
export function createDeviceLocalAgent(
  options: Readonly<{
    dataDir: string
    credentialStore: VaultKeyStore
    messagingSecrets?: DesktopAuthKeychainPort
    authorizeMessaging?: (workspaceId: string) => boolean
    host: () => (PiDeviceLocalHost & LocalHostTarget) | undefined
    /** The host's manager: why it is not serving, and Settings › Providers' Start. */
    hostControl?: PiHostControl
    /** This machine's own provider keys, which every workspace inherits. */
    machineKeys?: MachineProviderKeys
    /** Machines paired directly; one the person chose runs the turns instead of this host. */
    direct?: DirectMachines
    boundProjects?: () => readonly Project[]
    authorizeProjects?: LocalProjectAuthorization
    authorizeProjectConversations?: ProjectConversationAuthorization
    deviceHomeHistory?: DeviceHomeHistory
    /** Adea as the signed-in person, for agents that live with a provider; undefined signed out. */
    externalAgentCloud?: () => ExternalAgentCloud | undefined
    /** The keychain service the links' keys are kept under. */
    externalAgentSecretsService?: string
    log?: (line: string) => void
    storePath?: string
    /** Background updates for delivery (adea#439). */
    activity?: (event: ActivityEvent) => void
  }>
) {
  const secretsService = options.externalAgentSecretsService ?? EXTERNAL_AGENT_SECRETS_SERVICE
  let scope: LocalContentScope | undefined
  let opened: LocalAgentStore | undefined
  // Opened on first use, so a store that cannot open never stops the app from starting.
  const store = new Proxy({} as LocalAgentStore, {
    get(_target, key) {
      opened ??= openLocalAgentStore(options.storePath ?? localAgentStorePath(options.dataDir))
      return Reflect.get(opened, key, opened)
    },
  })
  return createLocalAgent({
    store,
    messagingSecrets: options.messagingSecrets,
    authorizeMessaging: options.authorizeMessaging,
    scope: () => {
      if (!scope) {
        const seed = loadPiDeviceSeed(options.credentialStore)
        const identity = derivePiDeviceIdentity(seed)
        scope = { identity, pairing: deriveLocalPiDevicePairing(seed, identity) }
      }
      return scope
    },
    host: options.host,
    keyHost: options.host,
    ...(options.direct ? { direct: directLeadHost(options.direct) } : {}),
    ...(options.hostControl ? { keyHostControl: options.hostControl } : {}),
    ...(options.machineKeys ? { machineKeys: options.machineKeys } : {}),
    boundProjects: options.boundProjects,
    deviceHomeHistory: options.deviceHomeHistory,
    authorizeProjects: options.authorizeProjects,
    authorizeProjectConversations: options.authorizeProjectConversations,
    ...(options.activity ? { activity: options.activity } : {}),
    ...(options.externalAgentCloud
      ? {
          externalAgents: {
            cloud: options.externalAgentCloud,
            secrets: {
              get: (account) =>
                options.credentialStore.get(secretsService, account)?.toString('utf8'),
              set: (account, value) =>
                options.credentialStore.set(secretsService, account, Buffer.from(value, 'utf8')),
              delete: (account) => options.credentialStore.delete(secretsService, account),
            },
            ...(options.log ? { log: options.log } : {}),
          },
        }
      : {}),
  })
}
