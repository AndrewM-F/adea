import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamInvite,
  RoamPeopleOps,
  RoamPeopleUnavailable,
  RoamPlaceParty,
  RoamRole,
  RoamStoppedRuns,
} from '@adea-ai/types/roam/people'
import { createEffect, createSignal, type Accessor } from 'solid-js'

export type RoamPeopleConnection = RoamConnection<RoamPeopleOps>

export const ROLES: readonly Readonly<{ value: RoamRole; label: string }>[] = [
  { value: 'viewer', label: 'Can view' },
  { value: 'participant', label: 'Can chat' },
  { value: 'editor', label: 'Can edit' },
  { value: 'admin', label: 'Admin' },
]
export const roleLabel = (role: RoamRole) => ROLES.find(({ value }) => value === role)!.label

export function partyName(party: RoamPlaceParty): string {
  if (party.name) return party.name
  return party.kind === 'agent' ? 'An agent' : 'Someone'
}

/** Who this is and where the role comes from. A place this person can't open is never named. */
export function partyDetail(party: RoamPlaceParty, self: string): string {
  const who =
    party.kind === 'agent'
      ? 'Agent'
      : party.kind === 'group'
        ? 'Group'
        : [party.id === self ? 'You' : '', party.owner ? 'Owner' : ''].filter(Boolean).join(' · ')
  const where = party.inherited ? (party.from ? `From ${party.from.name}` : 'From above') : ''
  return [who, where].filter(Boolean).join(' · ')
}

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

export function inviteDetail(invite: RoamInvite): string {
  const uses =
    invite.uses === 'unlimited'
      ? `${invite.used} joined`
      : invite.uses === 1
        ? invite.used > 0
          ? 'Used'
          : 'One use'
        : `${invite.used} of ${invite.uses} used`
  return [
    roleLabel(invite.role),
    invite.group ? `Joins ${invite.group.name}` : '',
    uses,
    `Expires ${day.format(new Date(invite.expiresAt))}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Words for a refusal. The reason is a fixed key, so it can be compared but is never shown. */
export function failureText(error: unknown, doing: string): string {
  const code = error instanceof RoamError ? error.code : 'failed'
  const reason = error instanceof RoamError ? error.reason : undefined
  if (reason === 'publication_unavailable') return 'Invites aren’t available on Pi Roam yet.'
  if (reason === 'own_account_needed')
    return `Couldn’t ${doing}. Invites work only on chats that run on your own provider keys.`
  if (reason === 'this_computer_only')
    return `Couldn’t ${doing}. Do this on the computer Pi Roam runs on.`
  if (reason === 'guests_only_follow') return 'Guests can only follow a conversation.'
  if (reason === 'guests_open')
    return `Couldn’t ${doing}. Pi Roam didn’t confirm that every machine is closed to guests.`
  if (reason === 'machine_in_chat')
    return `Couldn’t ${doing}. This conversation has a machine of its own, which can’t be closed to a guest beforehand.`
  if (reason === 'workspace_spend_unavailable')
    return `Couldn’t ${doing}. People can’t run chats on this workspace’s account yet.`
  if (reason === 'spend_limit_reached')
    return `Couldn’t ${doing}. Your spending limit is reached. Raise it in Settings first.`
  if (reason === 'spend_not_counted')
    return `Couldn’t ${doing}. What was spent isn’t known, so nobody new can chat.`
  if (code === 'not_found' || code === 'forbidden')
    return `Couldn’t ${doing}. You may no longer have access.`
  if (code === 'unavailable') return 'Couldn’t confirm. Check the list before you try again.'
  if (code === 'refused') return `Couldn’t ${doing}. Pi Roam doesn’t allow it.`
  return `Couldn’t ${doing}. Try again.`
}

/** What to say when someone's work may outlive their access; undefined when all of it stopped. */
export function stillRunningText({ left, unseen }: RoamStoppedRuns): string | undefined {
  if (left > 0)
    return `Access ended, but ${left === 1 ? 'a chat' : `${left} chats`} may still be running. Check and stop ${left === 1 ? 'it' : 'them'} yourself.`
  return unseen
    ? 'Access ended here. Work they passed on to chats you can’t open may still be running.'
    : undefined
}

export type Followed<T> = Readonly<{
  /** Undefined until the first answer, and again as soon as access ends. */
  value: Accessor<T | undefined>
  state: Accessor<'loading' | 'live' | 'unavailable' | 'failed' | 'off'>
  retry(): void
}>

type Handlers<T> = {
  onEvent(event: T | RoamPeopleUnavailable): void
  onEnd(error?: RoamError): void
}

/**
 * Follows a watch. What was shown is dropped the moment access ends or the watch fails, and an
 * event of a watch this one replaced is ignored. `source` reads what to watch and answers how to
 * open it, so a change of what it read opens the next one.
 */
export function followRoam<T extends { kind: string }>(
  source: () => (handlers: Handlers<T>) => () => void
): Followed<T> {
  const [value, setValue] = createSignal<T | undefined>()
  const [state, setState] = createSignal<ReturnType<Followed<T>['state']>>('loading')
  const [round, setRound] = createSignal(0)
  createEffect(
    () => [source(), round()] as const,
    ([open]) => {
      let current = true
      const drop = (next: 'unavailable' | 'failed' | 'off') => {
        setValue(undefined)
        setState(next)
      }
      setValue(undefined)
      setState('loading')
      const stop = open({
        onEvent: (event) => {
          if (!current) return
          if (event.kind === 'unavailable') return drop('unavailable')
          setValue(() => event as T)
          setState('live')
        },
        onEnd: (error) => {
          if (!current) return
          drop(!error ? 'unavailable' : error.code === 'off' ? 'off' : 'failed')
        },
      })
      return () => {
        current = false
        stop()
      }
    }
  )
  return { value, state, retry: () => setRound((count) => count + 1) }
}
