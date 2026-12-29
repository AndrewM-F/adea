import type { AgentHqApiClient, ApiAccountProfile } from '@adea-ai/api-client'
import { createSignal } from 'solid-js'

import {
  clearLegacyLocalProfile,
  isProfilePhoto,
  normalizeProfileName,
  profilePhotoBlob,
  type LocalProfile,
  takeLegacyLocalProfile,
} from './local-profile'

/**
 * The signed-in account's profile photo and name (Settings › Account). They belong to the account:
 * read from and saved to it, so every machine the account signs in on shows the same photo. Signed
 * out, or in a guest workspace, there is none: the rail, the account menu and Settings show the
 * default icon and no name. Nothing is kept on this device; signing out forgets it.
 */
export type AccountProfileClient = Pick<
  AgentHqApiClient,
  'getAccountProfile' | 'updateAccountProfile' | 'uploadAccountProfilePhoto'
>

export type AccountProfileBinding = Readonly<{ principalId: string; client: AccountProfileClient }>

/** Offered once after sign-in when this device kept a photo or name and the account has neither. */
export type LegacyProfileOffer = (legacy: LocalProfile, move: () => Promise<boolean>) => void

type State = Readonly<{
  binding: AccountProfileBinding | null
  /** The account answered: until it does, an empty name is unknown rather than unset. */
  read: boolean
  email: string
  name: string
  photo: string
}>

const signedOut: State = Object.freeze({
  binding: null,
  read: false,
  email: '',
  name: '',
  photo: '',
})
const [state, setState] = createSignal<State>(signedOut)
let generation = 0

const fromAccount = (profile: ApiAccountProfile | undefined) => ({
  email: profile?.email ?? '',
  // Not cut to the field's length: a name from sign-up may be longer.
  name: (profile?.displayName ?? profile?.name ?? '').replace(/\s+/g, ' ').trim(),
  photo: isProfilePhoto(profile?.photo) ? profile.photo : '',
})

/** The photo to show for the signed-in person, or undefined for the default icon. */
export function accountPhoto(): string | undefined {
  return state().photo || undefined
}

/** The confirmed email of the signed-in account; empty when unknown, or signed out. */
export function accountEmail(): string {
  return state().email
}

/**
 * What the signed-in person is called everywhere: the name they typed in Settings, else the one from
 * sign-up. Empty when unknown, or signed out.
 */
export function accountProfileName(): string {
  return state().name
}

/** True while a signed-in account is bound: only then is there a profile to read or change. */
export function accountProfileAvailable(): boolean {
  return state().binding !== null
}

function current(binding: AccountProfileBinding, token: number) {
  return token === generation && state().binding === binding
}

function apply(binding: AccountProfileBinding, token: number, profile: ApiAccountProfile) {
  if (current(binding, token)) setState({ binding, read: true, ...fromAccount(profile) })
}

/**
 * Binds the profile to the signed-in account, or (`null`) to no one. A new account reads its
 * profile; signing out forgets it at once, and deletes any copy an earlier version kept on this
 * device. Binding the same account again does nothing.
 */
export function bindAccountProfile(
  next: AccountProfileBinding | null,
  offer?: LegacyProfileOffer
): Promise<void> {
  const previous = state().binding
  if (
    next &&
    previous &&
    previous.principalId === next.principalId &&
    previous.client === next.client
  )
    return Promise.resolve()
  const token = ++generation
  if (!next) {
    setState(signedOut)
    if (previous) clearLegacyLocalProfile()
    return Promise.resolve()
  }
  // The same account through a new client (another workspace) keeps showing its photo meanwhile.
  const kept = previous?.principalId === next.principalId ? state() : signedOut
  setState({ ...kept, binding: next, read: false })
  return next.client.getAccountProfile().then(
    ({ profile }) => {
      if (!current(next, token)) return
      apply(next, token, profile)
      const legacy = takeLegacyLocalProfile()
      const accountEmpty = !profile.name && !profile.photo
      if (!accountEmpty || (!legacy.name && !legacy.photo) || !offer) return
      offer(legacy, async () => {
        // Moved into whichever client the same account is bound through now: a workspace switch
        // rebinds it, and the offer stays good. Another account, or none, gets nothing.
        const binding = state().binding
        if (binding?.principalId !== next.principalId) return false
        const now = generation
        try {
          if (legacy.photo) await uploadPhoto(binding, now, legacy.photo)
          if (legacy.name)
            apply(
              binding,
              now,
              (await binding.client.updateAccountProfile({ name: legacy.name })).profile
            )
          return true
        } catch {
          return false
        }
      })
    },
    // Unreachable account service: the default icon, nothing cached.
    () => undefined
  )
}

/** Reads the profile again when the read at sign-in failed, so a saved name is not shown as unset. */
export async function retryAccountProfile(): Promise<void> {
  const { binding, read } = state()
  if (!binding || read) return
  const token = generation
  try {
    const { profile } = await binding.client.getAccountProfile()
    // A save that finished meanwhile already answered with a newer profile.
    if (!state().read) apply(binding, token, profile)
  } catch {
    // Still unreachable: the next visit to Settings asks again.
  }
}

async function uploadPhoto(binding: AccountProfileBinding, token: number, photo: string) {
  apply(
    binding,
    token,
    (await binding.client.uploadAccountProfilePhoto(profilePhotoBlob(photo))).profile
  )
}

function bound() {
  const binding = state().binding
  if (!binding) throw new Error('Not signed in')
  return { binding, token: generation }
}

/** Uploads `photo` (a data URL from `profilePhotoFromFile`) to the account. Rejects on failure. */
export async function saveAccountPhoto(photo: string): Promise<void> {
  const { binding, token } = bound()
  await uploadPhoto(binding, token, photo)
}

/** Clears the account's photo. Rejects on failure. */
export async function removeAccountPhoto(): Promise<void> {
  const { binding, token } = bound()
  apply(binding, token, (await binding.client.updateAccountProfile({ photo: null })).profile)
}

/** Sets the account's name; empty goes back to the one from sign-up. Rejects on failure. */
export async function saveAccountProfileName(name: string): Promise<void> {
  const { binding, token } = bound()
  const normalized = normalizeProfileName(name)
  apply(
    binding,
    token,
    (await binding.client.updateAccountProfile({ name: normalized || null })).profile
  )
}
