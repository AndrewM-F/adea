// People, groups and invitations of a Pi Roam place. The answers are already limited to what the
// signed-in person may see: a place they have no role in is never named, only marked as above.

export type RoamRole = 'viewer' | 'participant' | 'editor' | 'admin'
export type RoamParty = Readonly<{ kind: 'person' | 'group'; id: string }>

/** Sent once when the person loses access; the watch then ends. Drop everything shown before. */
export type RoamPeopleUnavailable = Readonly<{ kind: 'unavailable' }>

export type RoamPlaceParty = Readonly<{
  key: string
  kind: 'person' | 'group' | 'agent'
  /** `id` and `name` are empty for the agent of a conversation this person has no role in. */
  id: string
  name: string
  role: RoamRole
  owner: boolean
  /** Whether a role is set for them at this place itself. */
  here: boolean
  /** Whether the role in effect comes from a place above. */
  inherited: boolean
  /** That place, only when this person has a role there too. */
  from: Readonly<{ id: string; name: string }> | null
}>

export type RoamInvite = Readonly<{
  id: string
  note: string
  role: RoamRole
  uses: number | 'unlimited'
  used: number
  group: Readonly<{ id: string; name: string }> | null
  expiresAt: number
}>

export type RoamCandidate = Readonly<{
  kind: 'person' | 'group'
  id: string
  name: string
  members?: number
}>

export type RoamPlacePeople = Readonly<{
  kind: 'people'
  place: Readonly<{ id: string; name: string; private: boolean }>
  /** The signed-in person's own id. */
  self: string
  role: RoamRole
  parties: readonly RoamPlaceParty[]
  /** Only for someone who may share this place. */
  share: Readonly<{
    invites: readonly RoamInvite[]
    candidates: readonly RoamCandidate[]
    /** Who loses this place when it becomes private; an unnamed one has an empty name. */
    leaving: readonly Readonly<{ name: string; role: RoamRole }>[]
  }> | null
}>

export type RoamGroupMembers = Readonly<{
  kind: 'group'
  id: string
  name: string
  canChange: boolean
  members: readonly Readonly<{ id: string; name: string; removable: boolean }>[]
}>

export type RoamEveryone = Readonly<{
  kind: 'everyone'
  people: readonly Readonly<{
    id: string
    name: string
    owner: boolean
    machineOwner: boolean
    roles: number
  }>[]
}>

/** `this-computer`: Roam has no network address, so the link opens on this computer only. */
export type RoamInviteLink = Readonly<{ url: string; reach: 'this-computer' | 'network' }>

type Nothing = Record<string, never>
/** `''` is the place this workspace maps to. */
type AtPlace = Readonly<{ place: string }>
type AtGroup = AtPlace & Readonly<{ group: string }>
type Call<Input, Output> = { mode: 'call'; input: Input; output: Output }
type Watch<Input, Event> = { mode: 'watch'; input: Input; event: Event | RoamPeopleUnavailable }

/**
 * What became of the work of people who lost access: runs would go on spending the owner's keys.
 * `left` may still run. `unseen`: some may also run in places the signed-in person can't open.
 */
export type RoamStoppedRuns = Readonly<{ stopped: number; left: number; unseen: boolean }>

/** Giving access is refused where the workspace pays for the runs. Taking it away never is, and it
 * answers once the runs were stopped. */
export interface RoamPeopleOps {
  'people.watch': Watch<AtPlace, RoamPlacePeople>
  /** `inherit` clears what was set at this place. */
  'people.giveRole': Call<
    AtPlace & Readonly<{ party: RoamParty; role: Exclude<RoamRole, 'viewer'> | 'inherit' }>,
    void
  >
  /** `none` keeps them out even with a role above. */
  'people.limitRole': Call<
    AtPlace & Readonly<{ party: RoamParty; role: 'viewer' | 'none' }>,
    RoamStoppedRuns
  >
  'people.openAccess': Call<AtPlace, void>
  'people.limitAccess': Call<AtPlace, RoamStoppedRuns>
  /** For a guest, who can only follow one conversation: `place` is a session. Every machine it reaches
   * is closed to guests first, and without that there is no link. */
  'people.invite': Call<
    AtPlace &
      Readonly<{
        uses?: number
        expiresInMs?: number
        note?: string
      }>,
    RoamInviteLink & Readonly<{ invite: string }>
  >
  /** `null` once the link expired. */
  'people.inviteLink': Call<AtPlace & Readonly<{ invite: string }>, RoamInviteLink | null>
  /** Who joined by a link. `leaves`: revoking it with its people takes them off this Pi. */
  'people.invitePeople': Call<
    AtPlace & Readonly<{ invite: string }>,
    readonly Readonly<{ id: string; name: string; leaves: boolean }>[]
  >
  'people.revokeInvite': Call<
    AtPlace & Readonly<{ invite: string; removePeople: boolean }>,
    RoamStoppedRuns
  >
  'people.group': Watch<AtGroup, RoamGroupMembers>
  'people.makeGroup': Call<AtPlace & Readonly<{ name: string }>, Readonly<{ group: string }>>
  'people.renameGroup': Call<AtGroup & Readonly<{ name: string }>, void>
  'people.removeGroup': Call<AtGroup, RoamStoppedRuns>
  'people.addMember': Call<AtGroup & Readonly<{ person: string }>, void>
  'people.removeMember': Call<AtGroup & Readonly<{ person: string }>, RoamStoppedRuns>
  /** The owner's list of everyone on this Pi; `unavailable` for anyone else. */
  'people.everyone': Watch<Nothing, RoamEveryone>
  'people.signOut': Call<Readonly<{ person: string }>, RoamStoppedRuns>
  'people.remove': Call<Readonly<{ person: string }>, RoamStoppedRuns>
}
