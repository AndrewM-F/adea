import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { cn } from '@adea-ai/app-ui/lib/utils'
import type { AgentSummary } from '@adea-ai/types'
import { Bot } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'

import { onAccountStorageCleared } from './account-storage'
import { isProfilePhoto } from './local-profile'

/**
 * Uploaded Agent images. Local first, like the profile photo: each is a small square data URL
 * kept on this device and never sent to the account server. Without an upload the lead Agent
 * shows Octy, an Agent that lives with a provider shows that provider's icon, and every other Agent
 * shows the bot icon.
 */
export const AGENT_AVATARS_STORAGE_KEY = 'adea:agent-avatars:v1'
const AGENT_AVATARS_MAX = 200
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export type AgentAvatars = Readonly<Record<string, string>>

type AvatarStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type AvatarAgent = Pick<AgentSummary, 'id' | 'avatarRef' | 'isWorkspaceLead'> &
  Readonly<{ external?: Pick<NonNullable<AgentSummary['external']>, 'provider'> }>

/** The icon of the provider's own agent: a Grok Bot's head, a dot. Never the company's logo. */
type ExternalAgentProvider = NonNullable<AgentSummary['external']>['provider']
const EXTERNAL_AGENT_ICONS = {
  grok_bot: '/third-party/grok-bot-avatar.svg',
  openai_dot: '/third-party/openai-dot-avatar.svg',
} as const satisfies Record<ExternalAgentProvider, string>

const EXTERNAL_AGENT_PROVIDER_BY_ICON: Readonly<Record<string, ExternalAgentProvider>> = {
  '/third-party/grok-bot-avatar.svg': 'grok_bot',
  '/third-party/grok-bot-mark.svg': 'grok_bot',
  '/third-party/openai-dot-avatar.svg': 'openai_dot',
  '/third-party/openai-dot-mark.svg': 'openai_dot',
}

/** Provider key when `src` is a built-in monochrome external agent icon, so UI renders it themed. */
export function externalAgentMarkProvider(
  src: string | undefined
): ExternalAgentProvider | undefined {
  return src ? EXTERNAL_AGENT_PROVIDER_BY_ICON[src] : undefined
}

function browserStorage(): AvatarStorage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

export function normalizeAgentAvatars(value: unknown): AgentAvatars {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const avatars: Record<string, string> = {}
  // The newest are last (`setAgentAvatar`), and they are the ones kept.
  for (const [agentId, photo] of Object.entries(value).slice(-AGENT_AVATARS_MAX))
    if (AGENT_ID_PATTERN.test(agentId) && isProfilePhoto(photo)) avatars[agentId] = photo
  return avatars
}

export function readAgentAvatars(
  storage: AvatarStorage | undefined = browserStorage()
): AgentAvatars {
  try {
    return normalizeAgentAvatars(JSON.parse(storage?.getItem(AGENT_AVATARS_STORAGE_KEY) ?? 'null'))
  } catch {
    return {}
  }
}

/** False when the device refused to store it (quota, private mode); the change still shows. */
export function writeAgentAvatars(
  avatars: AgentAvatars,
  storage: AvatarStorage | undefined = browserStorage()
): boolean {
  try {
    const normalized = normalizeAgentAvatars(avatars)
    if (Object.keys(normalized).length === 0) storage?.removeItem(AGENT_AVATARS_STORAGE_KEY)
    else storage?.setItem(AGENT_AVATARS_STORAGE_KEY, JSON.stringify(normalized))
    return Boolean(storage)
  } catch {
    return false
  }
}

let avatarsSignal: ReturnType<typeof createSignal<AgentAvatars>> | undefined

function signal() {
  if (avatarsSignal) return avatarsSignal
  avatarsSignal = createSignal(readAgentAvatars())
  const [, set] = avatarsSignal
  // Another window of the app changed it.
  globalThis.addEventListener?.('storage', (event: StorageEvent) => {
    if (event.key === AGENT_AVATARS_STORAGE_KEY || event.key === null) set(readAgentAvatars())
  })
  onAccountStorageCleared(() => set(readAgentAvatars()))
  return avatarsSignal
}

/** The uploaded image for one Agent, tracked; empty when it has none. */
export function uploadedAgentAvatar(agentId: string): string {
  return signal()[0]()[agentId] ?? ''
}

/**
 * Stores an Agent's uploaded image; an empty `photo` removes it. False when the device refused to
 * keep the change, which then shows only until the app restarts.
 */
export function setAgentAvatar(agentId: string, photo: string): boolean {
  // The updater sees an earlier change not flushed yet; a read of the signal would not.
  let normalized: AgentAvatars = {}
  signal()[1]((current) => {
    const next: Record<string, string> = { ...current }
    delete next[agentId]
    if (photo) next[agentId] = photo
    return (normalized = normalizeAgentAvatars(next))
  })
  return writeAgentAvatars(normalized)
}

/** The icon of the provider an Agent lives with; undefined for ADEA's own Agents. */
export function externalAgentIcon(agent: Pick<AvatarAgent, 'external'> | undefined) {
  return agent?.external && EXTERNAL_AGENT_ICONS[agent.external.provider]
}

/**
 * The image an Agent shows everywhere, tracked: its own (`agentOwnImage`), else the icon of the
 * provider it lives with. Undefined means the bot icon.
 */
export function agentAvatarSrc(agent: AvatarAgent | undefined): string | undefined {
  return agentOwnImage(agent) ?? externalAgentIcon(agent)
}

/** The image given to an Agent itself: its upload, else its stored reference, else Octy for the lead. */
export function agentOwnImage(agent: AvatarAgent | undefined): string | undefined {
  if (!agent) return undefined
  return (
    uploadedAgentAvatar(agent.id) ||
    agent.avatarRef ||
    (agent.isWorkspaceLead === true ? OCTY_FACE_SRC : undefined) ||
    undefined
  )
}

/** An Agent's image filling its box, or the bot icon when it has none or the image fails. */
export function AgentAvatarMark(props: { src?: string; class?: string }) {
  // Derived from the source: a new image gets its own chance to load. `ownedWrite`: a DOM may
  // dispatch `error` synchronously while the `src` attribute is set during render.
  const [failed, setFailed] = createSignal(
    () => {
      void props.src
      return false
    },
    { ownedWrite: true }
  )
  const externalMark = () => externalAgentMarkProvider(props.src)
  return (
    <Show
      when={externalMark()}
      fallback={
        <Show
          when={props.src && !failed()}
          fallback={<Bot aria-hidden="true" class={props.class} />}
        >
          <img
            src={props.src}
            alt=""
            class={`rounded-full object-cover ${props.class ?? ''}`}
            decoding="async"
            referrerpolicy="no-referrer"
            data-agent-avatar=""
            onError={() => setFailed(true)}
          />
        </Show>
      }
    >
      {(provider) => (
        <span
          aria-hidden="true"
          data-agent-avatar=""
          data-external-agent-mark={provider()}
          class={cn('inline-block shrink-0 bg-foreground', props.class)}
        />
      )}
    </Show>
  )
}
