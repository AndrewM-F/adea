// Settings › Machines › Providers › Accounts and the New Thread account picker: the separate
// provider sign-ins this machine keeps for a harness (apps/desktop/shell/src/provider-profiles.ts).
// Every reply is decoded strictly; the renderer never sees a path, token or email.
import type {
  ProviderProfile,
  ProviderProfileFamily,
  ProviderProfilesService,
} from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

const FAMILIES: readonly ProviderProfileFamily[] = ['claude-code', 'codex', 'gemini']
const isFamily = (value: unknown): value is ProviderProfileFamily =>
  FAMILIES.includes(value as ProviderProfileFamily)

function decodeProfile(value: unknown): ProviderProfile {
  const item = value as Record<string, unknown> | null
  if (
    !item ||
    typeof item !== 'object' ||
    typeof item.id !== 'string' ||
    !isFamily(item.family) ||
    typeof item.label !== 'string' ||
    typeof item.createdAt !== 'string' ||
    typeof item.signedIn !== 'boolean' ||
    (item.identity !== 'verified' && item.identity !== 'unverified') ||
    typeof item.activeRuns !== 'number'
  )
    throw new Error('corrupt_state')
  return {
    id: item.id,
    family: item.family,
    label: item.label,
    createdAt: item.createdAt,
    signedIn: item.signedIn,
    identity: item.identity,
    ...(item.sameAsSystemDefault === true ? { sameAsSystemDefault: true as const } : {}),
    ...(typeof item.sameAsProfileId === 'string' ? { sameAsProfileId: item.sameAsProfileId } : {}),
    activeRuns: item.activeRuns,
  }
}

function decodeProviderProfiles(value: unknown): readonly ProviderProfile[] {
  const profiles = (value as { profiles?: unknown } | null)?.profiles
  if (!Array.isArray(profiles)) throw new Error('corrupt_state')
  return profiles.map(decodeProfile)
}

export const desktopProviderProfilesService: ProviderProfilesService = Object.freeze({
  list: async () => {
    const reply = await invoke<unknown>('provider_profiles_list')
    const families = (reply as { families?: unknown } | null)?.families
    return {
      families: Array.isArray(families) ? families.filter(isFamily) : [],
      profiles: decodeProviderProfiles(reply),
    }
  },
  add: async (family, label) =>
    decodeProviderProfiles(await invoke<unknown>('provider_profiles_add', { family, label })),
  signIn: async (id) =>
    decodeProviderProfiles(await invoke<unknown>('provider_profiles_sign_in', { id })),
  cancelSignIn: async (id) => {
    await invoke<unknown>('provider_profiles_cancel_sign_in', { id })
  },
  remove: async (id) =>
    decodeProviderProfiles(await invoke<unknown>('provider_profiles_remove', { id })),
})
