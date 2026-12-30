// Wires this machine's conversation store to its device identity and its running Pi host.
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { ActivityEvent } from '@adea-ai/dev-view/chat/notifications'
import type { Project } from '../../../../../packages/types/src/dev-runtime'
import type { DesktopAuthKeychainPort } from '../desktop-auth-store'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from '../pi-device/identity'
import { deriveLocalPiDevicePairing } from '../pi-device/local-pairing'
import type { PiDeviceLocalHost, PiHostControl } from '../pi-device/local-credentials'
import type { DirectMachines } from '../pi-device/direct-machines'
import type { DeviceHomeHistory } from './home-backup'
import type { RoamHistoryAccess } from '../pi-device/roam-history'
import { inventorySkills } from '../dev-runtime/skills/inventory'
import type { AgentSkillSource } from './agent-profile'
import { directLeadHost } from './direct-host'
import type { LocalHostTarget } from './host-session'
import type { ExternalAgentSecretStore } from './external-agent-secrets'
import type { ExternalAgentCloud, ExternalAgentStreamOpener } from './external-agents'
import {
  createLocalAgent,
  type AgentSkillsPort,
  type LocalAgentOptions,
  type LocalContentScope,
} from './service'
import type { LocalProjectAuthorization } from './projects'
import type { ProjectConversationAuthorization } from './project-conversations'
import { localAgentStorePath, openDeviceAgentStore, type LocalAgentStore } from './store'
import { keepGoodCopies, type KeptStore } from '../store-good-copy'

/** How long one read of the installed skills is reused. */
const AGENT_SKILLS_CACHE_MS = 30_000
/** The longest SKILL.md an agent's turn reads. */
const AGENT_SKILL_FILE_MAX = 64 * 1024

/**
 * The global skills installed on this machine (Plugins › Skills' inventory), for agents' profiles:
 * by id, with the digest of each skill's files, and a skill's SKILL.md by id.
 */
function deviceAgentSkills(
  inventory: typeof inventorySkills = inventorySkills,
  now: () => number = Date.now
): AgentSkillsPort {
  let cached:
    | { at: number; entries: Promise<Map<string, AgentSkillSource & { path: string }>> }
    | undefined
  const entries = (fresh = false) => {
    if (fresh || !cached || now() - cached.at > AGENT_SKILLS_CACHE_MS) {
      const at = now()
      const read = inventory({ scopes: ['global'] }).then(
        (snapshot) =>
          new Map(
            snapshot.entries.map((entry) => [
              entry.id,
              {
                id: entry.id,
                name: entry.name,
                ...(entry.description ? { description: entry.description } : {}),
                ...(entry.digest ? { digest: entry.digest } : {}),
                scope: entry.scope,
                valid:
                  entry.presence.onDisk &&
                  !['missing', 'invalid', 'conflicting'].includes(entry.state),
                path: entry.realPath,
              },
            ])
          )
      )
      cached = { at, entries: read }
      read.catch(() => {
        if (cached?.entries === read) cached = undefined
      })
    }
    return cached.entries
  }
  return {
    inventory: async (fresh) =>
      [...(await entries(fresh)).values()].map(({ path: _path, ...skill }) => skill),
    read: async (id) => {
      const skill = (await entries()).get(id)
      if (!skill) return undefined
      const file = join(skill.path, 'SKILL.md')
      const info = await stat(file)
      if (!info.isFile() || info.size > AGENT_SKILL_FILE_MAX) return undefined
      return readFile(file, 'utf8')
    },
  }
}

/** Tells the window an agent's message joined a conversation: `{ channelId }`. */
export const LOCAL_CONVERSATION_CHANGED_EVENT = 'local-conversation-changed'
export const EXTERNAL_AGENT_REPLIES_WAITING_EVENT = 'external-agent-replies-waiting'

/** A long history takes a moment to copy, so the good copy is at most this old. */
const STORE_COPY_EVERY_MS = 6 * 60 * 60_000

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
    trustedTaskWorkspaceId?: () => string | undefined
    /** Backend-only disposable Roam pilot; normal startup does not install one. */
    roamPilot?: LocalAgentOptions['roamPilot']
    /** This computer's Pi Roam, for the window's own chats. */
    roam?: LocalAgentOptions['roam']
    /** Runs ADEA's own turns in this computer's Pi Roam. */
    roamTurns: LocalAgentOptions['roamTurns']
    authorizeMessaging?: (workspaceId: string) => boolean
    signedInMessaging?: LocalAgentOptions['signedInMessaging']
    host: () => (PiDeviceLocalHost & LocalHostTarget) | undefined
    /** The host's manager: why it is not serving, and its switch. */
    hostControl?: PiHostControl
    /** Machines paired directly; one the person chose runs the turns instead of this host. */
    direct?: DirectMachines
    boundProjects?: () => readonly Project[]
    authorizeProjects?: LocalProjectAuthorization
    authorizeProjectConversations?: ProjectConversationAuthorization
    deviceHomeHistory?: DeviceHomeHistory
    roamHistory?: () => RoamHistoryAccess | undefined
    /** Adea as the signed-in person, for agents that live with a provider; undefined signed out. */
    externalAgentCloud?: () => ExternalAgentCloud | undefined
    /** Opens an authenticated push WebSocket for one external agent link; undefined signed out. */
    externalAgentStream?: ExternalAgentStreamOpener
    /** Notifies windows when a signed-in external agent has opened replies/posts waiting. */
    externalAgentRepliesWaiting?: (workspaceId: string) => void
    /** Where the links' keys are kept; without it no agent can be linked from this machine. */
    externalAgentSecrets?: ExternalAgentSecretStore
    log?: (line: string) => void
    storePath?: string
    /** Background updates for delivery (adea#439), and whether a question still waits. */
    activity?: (event: ActivityEvent, waiting: () => boolean) => void
    /** A message joined this conversation (`LOCAL_CONVERSATION_CHANGED_EVENT`). */
    conversationChanged?: LocalAgentOptions['conversationChanged']
  }>
) {
  let scope: LocalContentScope | undefined
  let opened: LocalAgentStore | undefined
  let keptStore: KeptStore | undefined
  // Opened on first use, so a store that cannot open never stops the app from starting.
  const storePath = options.storePath ?? localAgentStorePath(options.dataDir)
  const openStore = () => {
    if (opened) return opened
    opened = openDeviceAgentStore(
      storePath,
      options.log,
      (kept, copyFrom) => (keptStore = copyFrom ? { kept, copyFrom } : kept)
    )
    keepGoodCopies(storePath, STORE_COPY_EVERY_MS, options.log)
    return opened
  }
  const store = new Proxy({} as LocalAgentStore, {
    get(_target, key) {
      const current = openStore()
      return Reflect.get(current, key, current)
    },
  })
  const agent = createLocalAgent({
    store,
    messagingSecrets: options.messagingSecrets,
    trustedTaskWorkspaceId: options.trustedTaskWorkspaceId,
    roamPilot: options.roamPilot,
    ...(options.roam ? { roam: options.roam } : {}),
    roamTurns: options.roamTurns,
    authorizeMessaging: options.authorizeMessaging,
    ...(options.signedInMessaging ? { signedInMessaging: options.signedInMessaging } : {}),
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
    agentSkills: deviceAgentSkills(),
    ...(options.direct ? { direct: directLeadHost(options.direct) } : {}),
    ...(options.hostControl ? { keyHostControl: options.hostControl } : {}),
    boundProjects: options.boundProjects,
    deviceHomeHistory: options.deviceHomeHistory,
    roamHistory: options.roamHistory,
    authorizeProjects: options.authorizeProjects,
    authorizeProjectConversations: options.authorizeProjectConversations,
    ...(options.activity ? { activity: options.activity } : {}),
    ...(options.conversationChanged ? { conversationChanged: options.conversationChanged } : {}),
    ...(options.log ? { log: options.log } : {}),
    ...(options.externalAgentCloud && options.externalAgentSecrets
      ? {
          externalAgents: {
            cloud: options.externalAgentCloud,
            resultIndexPath: join(options.dataDir, 'octy-result-files.json'),
            ...(options.externalAgentStream ? { openStream: options.externalAgentStream } : {}),
            ...(options.externalAgentRepliesWaiting
              ? { onRepliesWaiting: options.externalAgentRepliesWaiting }
              : {}),
            secrets: options.externalAgentSecrets,
            ...(options.log ? { log: options.log } : {}),
          },
        }
      : {}),
  })
  return Object.assign(agent, {
    /** Where a damaged store was kept when a new one took its place, told once. */
    takeKeptStore(): KeptStore | undefined {
      openStore()
      const kept = keptStore
      keptStore = undefined
      return kept
    },
    /** The signed-out Home's projects, for the ones that follow a sign-in (`carry-over.ts`). */
    homeProjects: {
      list: (workspaceId: string) => openStore().listProjects(workspaceId),
      inUse: (workspaceId: string, projectId: string) =>
        openStore().projectInUse(workspaceId, projectId),
      leave(workspaceId: string, projectId: string) {
        const project = openStore().project(workspaceId, projectId)
        if (project && !project.deleted) openStore().saveProject(project.summary, true)
      },
    },
  })
}
