import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type { AgentSummary } from '@adea-ai/types'
import { Bot } from 'lucide-solid'
import { createEffect, createSignal, Show } from 'solid-js'

import { isProfilePhoto } from './local-profile'

/**
 * Uploaded Agent images. Local first, like the profile photo: each is a small square data URL
 * kept on this device and never sent to the account server. Without an upload the lead Agent
 * shows Octy and every other Agent shows the bot icon.
 */
export const AGENT_AVATARS_STORAGE_KEY = 'adea:agent-avatars:v1'
const AGENT_AVATARS_MAX = 200
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export type AgentAvatars = Readonly<Record<string, string>>

type AvatarStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type AvatarAgent = Pick<AgentSummary, 'id' | 'avatarRef' | 'isWorkspaceLead'>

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
  for (const [agentId, photo] of Object.entries(value).slice(0, AGENT_AVATARS_MAX))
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
  return avatarsSignal
}

/** The uploaded image for one Agent, tracked; empty when it has none. */
export function uploadedAgentAvatar(agentId: string): string {
  return signal()[0]()[agentId] ?? ''
}

/** Stores an Agent's uploaded image; an empty `photo` removes it. */
export function setAgentAvatar(agentId: string, photo: string): boolean {
  const next: Record<string, string> = { ...signal()[0]() }
  if (photo) next[agentId] = photo
  else delete next[agentId]
  const normalized = normalizeAgentAvatars(next)
  signal()[1](normalized)
  return writeAgentAvatars(normalized)
}

/**
 * The image an Agent shows everywhere, tracked: its upload, else its stored reference, else Octy
 * for the lead. Undefined means the bot icon.
 */
export function agentAvatarSrc(agent: AvatarAgent | undefined): string | undefined {
  if (!agent) return undefined
  return (
    uploadedAgentAvatar(agent.id) ||
    agent.avatarRef ||
    (agent.isWorkspaceLead === true ? OCTY_FACE_SRC : undefined)
  )
}

/** An Agent's image filling its box, or the bot icon when it has none or the image fails. */
export function AgentAvatarMark(props: { src?: string; class?: string }) {
  const [failed, setFailed] = createSignal(false)
  createEffect(() => {
    void props.src
    setFailed(false)
  })
  return (
    <Show when={props.src && !failed()} fallback={<Bot aria-hidden="true" class={props.class} />}>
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
  )
}
