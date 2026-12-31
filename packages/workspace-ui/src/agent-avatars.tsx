import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { cn } from '@adea-ai/app-ui/lib/utils'
import type { AgentSummary } from '@adea-ai/types'
import { Bot } from '@lucide/solid'
import { createMemo, createSignal, Show, untrack } from 'solid-js'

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

/** Provider key when `src` is a built-in monochrome external agent icon, so UI renders it themed. */
export function externalAgentMarkProvider(
  src: string | undefined
): ExternalAgentProvider | undefined {
  switch (src) {
    case '/third-party/grok-bot-avatar.svg':
    case '/third-party/grok-bot-mark.svg':
      return 'grok_bot'
    case '/third-party/openai-dot-avatar.svg':
    case '/third-party/openai-dot-mark.svg':
      return 'openai_dot'
    default:
      return undefined
  }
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
  const keys = Object.keys(value)
  const start = Math.max(0, keys.length - AGENT_AVATARS_MAX)
  const avatars: Record<string, string> = {}
  // The newest are last (`setAgentAvatar`), and they are the ones kept.
  for (let index = start; index < keys.length; index += 1) {
    const agentId = keys[index]!
    if (!AGENT_ID_PATTERN.test(agentId)) continue
    const photo = (value as Record<string, unknown>)[agentId]
    if (isProfilePhoto(photo)) avatars[agentId] = photo
  }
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

function countEntries(avatars: AgentAvatars): number {
  let count = 0
  for (const key in avatars) if (Object.hasOwn(avatars, key)) count += 1
  return count
}

function storeAvatars(
  avatars: AgentAvatars,
  count: number,
  storage: AvatarStorage | undefined
): boolean {
  try {
    if (count === 0) storage?.removeItem(AGENT_AVATARS_STORAGE_KEY)
    else storage?.setItem(AGENT_AVATARS_STORAGE_KEY, JSON.stringify(avatars))
    return Boolean(storage)
  } catch {
    return false
  }
}

/** False when the device refused to store it (quota, private mode); the change still shows. */
export function writeAgentAvatars(
  avatars: AgentAvatars,
  storage: AvatarStorage | undefined = browserStorage()
): boolean {
  try {
    const normalized = normalizeAgentAvatars(avatars)
    return storeAvatars(normalized, countEntries(normalized), storage)
  } catch {
    return false
  }
}

type AgentAvatarSignal = {
  readonly get: () => string
  readonly set: (value: string) => void
  value: string
}

const agentAvatarSignals = new Map<string, AgentAvatarSignal>()
let avatarsSignal: ReturnType<typeof createSignal<AgentAvatars>> | undefined

function storedAvatar(avatars: AgentAvatars, agentId: string): string {
  return Object.hasOwn(avatars, agentId) ? avatars[agentId]! : ''
}

function publishAgentAvatar(agentId: string, avatars: AgentAvatars): void {
  const entry = agentAvatarSignals.get(agentId)
  if (!entry) return
  const next = storedAvatar(avatars, agentId)
  if (entry.value === next) return
  entry.value = next
  entry.set(next)
}

function publishAllAgentAvatars(avatars: AgentAvatars): void {
  for (const agentId of agentAvatarSignals.keys()) publishAgentAvatar(agentId, avatars)
}

function signal() {
  if (avatarsSignal) return avatarsSignal
  avatarsSignal = createSignal(readAgentAvatars())
  const replace = () => {
    const next = readAgentAvatars()
    avatarsSignal![1](next)
    publishAllAgentAvatars(next)
  }
  // Another window of the app changed it.
  globalThis.addEventListener?.('storage', (event: StorageEvent) => {
    if (event.key === AGENT_AVATARS_STORAGE_KEY || event.key === null) replace()
  })
  onAccountStorageCleared(replace)
  return avatarsSignal
}

/** The uploaded image for one Agent, tracked; empty when it has none. */
export function uploadedAgentAvatar(agentId: string): string {
  let entry = agentAvatarSignals.get(agentId)
  if (!entry) {
    const source = signal()
    const initial = untrack(() => storedAvatar(source[0](), agentId))
    const [get, set] = createSignal(initial)
    entry = { get, set: (value) => set(value), value: initial }
    agentAvatarSignals.set(agentId, entry)
  }
  return entry.get()
}

/**
 * Stores an Agent's uploaded image; an empty `photo` removes it. False when the device refused to
 * keep the change, which then shows only until the app restarts.
 */
export function setAgentAvatar(agentId: string, photo: string): boolean {
  let normalized: AgentAvatars = {}
  let evicted: string | undefined
  let count = 0
  // The updater sees an earlier change not flushed yet; a read of the signal would not.
  signal()[1]((current) => {
    const keys = Object.keys(current)
    const had = Object.hasOwn(current, agentId)
    const adding = Boolean(photo) && AGENT_ID_PATTERN.test(agentId) && isProfilePhoto(photo)
    const next: Record<string, string> = {}
    for (const key of keys) {
      if (key !== agentId) next[key] = current[key]!
    }
    if (adding) next[agentId] = photo
    const added = adding && Object.hasOwn(next, agentId)
    const total = keys.length - (had ? 1 : 0) + (added ? 1 : 0)
    if (total > AGENT_AVATARS_MAX) {
      const nextKeys = Object.keys(next)
      const overflow = nextKeys.length - AGENT_AVATARS_MAX
      for (let index = 0; index < overflow; index += 1) {
        evicted = nextKeys[index]!
        delete next[evicted]
      }
      count = AGENT_AVATARS_MAX
    } else {
      count = total
    }
    return (normalized = next as AgentAvatars)
  })
  publishAgentAvatar(agentId, normalized)
  if (evicted !== undefined && evicted !== agentId) publishAgentAvatar(evicted, normalized)
  return storeAvatars(normalized, count, browserStorage())
}

/** The icon of the provider an Agent lives with; undefined for ADEA's own Agents. */
export function externalAgentIcon(agent: Pick<AvatarAgent, 'external'> | undefined) {
  switch (agent?.external?.provider) {
    case 'grok_bot':
      return '/third-party/grok-bot-avatar.svg'
    case 'openai_dot':
      return '/third-party/openai-dot-avatar.svg'
    default:
      return undefined
  }
}

/**
 * The image an Agent shows everywhere, tracked: its own (`agentOwnImage`), else the icon of the
 * provider it lives with. Undefined means the bot icon.
 */
export function agentAvatarSrc(agent: AvatarAgent | undefined): string | undefined {
  if (!agent) return undefined
  const uploaded = uploadedAgentAvatar(agent.id)
  if (uploaded) return uploaded
  const own = agent.avatarRef || (agent.isWorkspaceLead === true ? OCTY_FACE_SRC : undefined)
  return own || externalAgentIcon(agent)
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
  // One source read per parent update; equal sources do not re-run the fallback, image or error
  // state. The failure signal resets when the source value changes, giving a new image its chance.
  // `ownedWrite`: a DOM may dispatch `error` synchronously while the `src` attribute is set during
  // render.
  const src = createMemo(() => props.src)
  const [failed, setFailed] = createSignal(
    () => {
      void src()
      return false
    },
    { ownedWrite: true }
  )
  return (
    <Show
      when={externalAgentMarkProvider(src())}
      fallback={
        <Show when={src() && !failed()} fallback={<Bot aria-hidden="true" class={props.class} />}>
          <img
            src={src()}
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
