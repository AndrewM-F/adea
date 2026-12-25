// Places in Pi Roam (all projects, a project, a chat) as Settings shows and changes them. The shapes
// match the bridge's `places` and `placeTools` operations.

/** What a live view answers while the place is gone, or no longer shared with the person. */
export type RoamUnavailable = Readonly<{ kind: 'unavailable' }>

export type RoamPlace = Readonly<{
  id: string
  name: string
  kind: string
  role: 'viewer' | 'participant' | 'editor' | 'admin'
  /** The nearest place above it that the person has a role in. */
  parent: string | null
}>
export type RoamPlaceTree = Readonly<{ kind: 'places'; places: readonly RoamPlace[] }>

/** The place a setting comes from; null when the person has no role there. */
export type RoamSettingOrigin = Readonly<{ id: string; name: string }> | null

export type RoamPlaceSetting = Readonly<{
  thing: string
  kind: string
  name: string
  source: 'here' | 'above'
  from: RoamSettingOrigin
  /** `replaced`: a nearer setting of the same kind is used instead. */
  state: 'applies' | 'off' | 'replaced' | 'unavailable'
  /** Set by a file or a device policy: shown, never changed here. */
  locked: boolean
  can: Readonly<{ remove: boolean; switch: boolean }>
}>

export type RoamModelChoice = Readonly<{
  provider: string
  model: string
  thinking: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}>
export type RoamLocationChoice =
  | Readonly<{ kind: 'folder'; location: Readonly<{ machine: string; folder: string }> }>
  | Readonly<{ kind: 'scratch'; machine: string }>

/** What a new chat starts with at a place. */
export type RoamPlaceDefaults = Readonly<{
  thing: string
  source: 'here' | 'above'
  from: RoamSettingOrigin
  value: Readonly<{
    /** Null: chosen in each chat. */
    model: RoamModelChoice | null
    /** Null: a new empty folder on this computer. */
    location: RoamLocationChoice | null
    shared: boolean
    opensWith: string | null
  }>
  can: Readonly<{ edit: boolean }>
}>

export type RoamPlaceSettings = Readonly<{
  kind: 'settings'
  place: Readonly<{
    id: string
    name: string
    kind: string
    private: boolean
    /** Whether settings from the places above apply here. */
    inherits: boolean
    opensWith: Readonly<{ kind: 'view' | 'app'; id: string }> | null
  }>
  can: Readonly<{
    rename: boolean
    switch: boolean
    share: boolean
    archive: boolean
    move: boolean
    project: boolean
  }>
  defaults: RoamPlaceDefaults | null
  settings: readonly RoamPlaceSetting[]
}>

export type RoamToolSetName = 'coding' | 'context' | 'subagents'
export type RoamToolSet = Readonly<{
  set: RoamToolSetName
  thing: string
  source: 'here' | 'above'
  from: RoamSettingOrigin
  tools: readonly Readonly<{ name: string; on: boolean }>[]
  /** `override`: give this place its own set. `reset`: go back to the one above. */
  can: Readonly<{ edit: boolean; override: boolean; reset: boolean }>
}>
export type RoamPlaceTools = Readonly<{ kind: 'tools'; sets: readonly RoamToolSet[] }>

/** What a move takes from a place. Counts stand for what the person may not see by name. */
export type RoamMovePreview = Readonly<{
  settings: readonly string[]
  otherSettings: number
  /** An empty name is a person who has not given one. */
  people: readonly string[]
  otherPeople: number
  sessionsAffected: number
}>

type Call<Input, Output = unknown> = { mode: 'call'; input: Input; output: Output }
type Watch<Input, Event> = { mode: 'watch'; input: Input; event: Event }
type At = { place: string }

export interface RoamPlaceOps {
  'places.watch': Watch<Record<string, never>, RoamPlaceTree | RoamUnavailable>
  'places.settings': Watch<At, RoamPlaceSettings | RoamUnavailable>
  'places.rename': Call<At & { name: string }>
  'places.setOpensWith': Call<At & { opensWith: { kind: 'view' | 'app'; id: string } | null }>
  'places.setInherits': Call<At & { inherits: boolean }>
  'places.switchSetting': Call<At & { thing: string; on: boolean }>
  'places.removeSetting': Call<At & { thing: string }>
  'places.setDefaults': Call<
    At & {
      thing: string
      change: {
        model?: RoamModelChoice | null
        location?: RoamLocationChoice | null
        shared?: boolean
      }
    }
  >
  'places.archive': Call<At>
  'places.restore': Call<At & { under: string }>
  'places.archived': Call<
    { under: string },
    Readonly<{
      more: boolean
      places: readonly Readonly<{ id: string; name: string; kind: string }>[]
    }>
  >
  'places.movePreview': Call<At & { to: string }, RoamMovePreview>
  'places.move': Call<At & { to: string }>
  'places.makeProject': Call<
    { under: string; name: string; folder: string; private: boolean },
    Readonly<{ place: string }>
  >
  'placeTools.watch': Watch<At, RoamPlaceTools | RoamUnavailable>
  'placeTools.override': Call<At & { set: RoamToolSetName }>
  'placeTools.switch': Call<At & { set: RoamToolSetName; thing: string; tool: string; on: boolean }>
}
