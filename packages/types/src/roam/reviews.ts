/** A Roam session's review: its repository's changes and the comments on them. Reads only; none of
 * these operations can write to the repository. */

export type RoamReviewPlace = Readonly<{ machine: string; folder: string }>
/** Two entries of the stack, both included; `from` is the older one. */
export type RoamReviewRange = Readonly<{ from: string; to: string }>

export type RoamRevision = Readonly<{
  revision: string
  /** `working` is what is not committed yet. */
  kind: 'commit' | 'working'
  short: string
  title: string
  author: string
  at: number
}>

export type RoamStack = Readonly<{
  root: string
  backend: string
  branch: string
  base: Readonly<{ name: string; revision: string }> | null
  /** Newest first. */
  revisions: readonly RoamRevision[]
  cut: boolean
}>

export type RoamStackRead =
  | Readonly<{ kind: 'nowhere' }>
  | Readonly<{ kind: 'none'; at: RoamReviewPlace }>
  | Readonly<{ kind: 'repository'; stack: RoamStack; at: RoamReviewPlace }>

export type RoamChangedFile = Readonly<{
  path: string
  previous?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'typechange'
  additions: number
  deletions: number
  binary: boolean
}>

export type RoamChangedFiles = Readonly<{
  files: readonly RoamChangedFile[]
  /** A new folder with many files, listed as one entry until its files are asked for. */
  folders: readonly Readonly<{ path: string; files: number }>[]
  cut: boolean
}>

export type RoamReviewAnchor = Readonly<{
  path: string
  side: 'old' | 'new'
  line: number
  endLine: number
  /** The lines' text, which finds the comment again when they move. */
  quote: readonly string[]
  range: RoamReviewRange
}>

export type RoamReviewComment = Readonly<{
  comment: string
  /** The comment that starts the thread, or '' for that one. */
  parent: string
  anchor: RoamReviewAnchor
  body: string
  by: string
  authorName: string
  mine: boolean
  at: number
  /** A draft is its author's alone until it is sent. */
  state: 'draft' | 'open' | 'resolved'
}>

type Located = Readonly<{ session: string; at?: RoamReviewPlace }>
type OnComment = Readonly<{ session: string; comment: string }>

export interface RoamReviewOps {
  'reviews.stack': { mode: 'call'; input: Located; output: RoamStackRead }
  'reviews.files': {
    mode: 'call'
    input: Located & { range: RoamReviewRange; folder?: string }
    output: RoamChangedFiles
  }
  'reviews.patch': {
    mode: 'call'
    input: Located & { range: RoamReviewRange; path: string; previous?: string; full?: boolean }
    output: { text: string; cut: boolean }
  }
  'reviews.comments': {
    mode: 'watch'
    input: { session: string }
    event: { comments: readonly RoamReviewComment[] }
  }
  'reviews.comment': {
    mode: 'call'
    input: Located & { anchor: RoamReviewAnchor; body: string }
    output: { comment: string }
  }
  'reviews.reply': {
    mode: 'call'
    input: OnComment & { body: string }
    output: { comment: string }
  }
  'reviews.edit': { mode: 'call'; input: OnComment & { body: string }; output: unknown }
  'reviews.resolve': { mode: 'call'; input: OnComment & { resolved: boolean }; output: unknown }
  'reviews.remove': { mode: 'call'; input: OnComment; output: unknown }
  /** Gives the person's drafts to the session's agent, which starts a run. The same `requestId`
   * again lands once. */
  'reviews.send': {
    mode: 'call'
    input: { session: string; requestId: string }
    output: { sent: number }
  }
}
