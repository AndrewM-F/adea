/** What a pane shows of a document, canvas, app or other thing; never its content. */
export type RoamThing = Readonly<{
  thing: string
  kind: string
  name: string
  view: string | null
  /** The place it is shared from; null when it lives in the place asked about. */
  from: string | null
  openable: boolean
  ticks: readonly string[]
}>

/** Where a view lives. Without `thing` it is the place itself, such as a session. */
export type RoamAddress = Readonly<{ workspace: string; thing?: string }>

export type RoamLocation =
  | Readonly<{
      kind: 'ready'
      path: readonly Readonly<{
        workspace: string
        kind: string
        name: string
        present: boolean
      }>[]
      thing?: RoamThing
      /** For a place without `thing`: the view or app it opens with. */
      opensWith?: { kind: 'view'; view: string } | { kind: 'app'; app: string } | null
    }>
  /** Denied, deleted and never there read the same, so a link tells nothing apart. */
  | Readonly<{ kind: 'unavailable' }>

export interface RoamViewOps {
  'views.things': {
    mode: 'watch'
    input: { workspace: string; kind?: string }
    event: readonly RoamThing[]
  }
  'views.locate': { mode: 'watch'; input: RoamAddress; event: RoamLocation }
}
