// Documents in Pi Roam: Markdown texts several people and agents edit at once. Roam has the only
// copy; these are the operations the bridge offers on them (`roam-bridge/ops/documents.ts`).

/** `workspace` is the Roam place the document is in; left out, the one this Adea workspace maps to. */
export type RoamDocumentAt = Readonly<{ workspace?: string; document: string }>

export type RoamDocumentRow = Readonly<{
  document: string
  name: string
  /** It lives in a place above this one and is only shown here. */
  inherited: boolean
  writable: boolean
}>

export type RoamDocumentList = Readonly<{
  documents: readonly RoamDocumentRow[]
  mayMake: boolean
  mayRename: boolean
  mayRemove: boolean
  /** Comments go to a session's agent, so they need the document to live in a session. */
  inSession: boolean
}>

export type RoamDocumentCursor = Readonly<{
  client: number
  kind: 'person' | 'agent'
  name?: string
  anchor: number
  head: number
}>

/** `changes` are CodeMirror change sets as JSON. The numbers and the session are for one opening. */
export type RoamDocumentEvent =
  | Readonly<{
      kind: 'opened'
      session: string
      version: number
      markdown: string
      writable: boolean
    }>
  /** `id` is the push these changes came from; without it they are someone else's. */
  | Readonly<{ kind: 'changes'; version: number; changes: unknown; id?: string }>
  | Readonly<{ kind: 'cursors'; version: number; cursors: readonly RoamDocumentCursor[] }>
  | Readonly<{ kind: 'writable'; writable: boolean }>
  /** Roam has every change up to `version`. */
  | Readonly<{ kind: 'saved'; version: number }>
  /** An edit was refused for good and taken back. */
  | Readonly<{ kind: 'refused'; reason: 'too_large' | 'forbidden' | 'failed' }>

/** Without `from` and `to` a comment is about the whole document. */
export type RoamDocumentComment = Readonly<{ from?: number; to?: number; text: string }>

export type RoamDocumentOps = {
  'documents.list': {
    mode: 'watch'
    input: Readonly<{ workspace?: string }>
    event: RoamDocumentList
  }
  'documents.make': {
    mode: 'call'
    input: Readonly<{ workspace?: string; name: string; markdown?: string }>
    output: Readonly<{ document: string }>
  }
  'documents.rename': {
    mode: 'call'
    input: RoamDocumentAt & Readonly<{ name: string }>
    output: null
  }
  'documents.remove': { mode: 'call'; input: RoamDocumentAt; output: null }
  'documents.read': { mode: 'call'; input: RoamDocumentAt; output: Readonly<{ markdown: string }> }
  'documents.open': { mode: 'watch'; input: RoamDocumentAt; event: RoamDocumentEvent }
  /** Taken only on top of the newest version; the edit counts once it comes back in the watch. */
  'documents.push': {
    mode: 'call'
    input: Readonly<{ session: string; version: number; id: string; changes: unknown }>
    output: Readonly<{ accepted: boolean; version: number }>
  }
  'documents.select': {
    mode: 'call'
    input: Readonly<{ session: string; version: number; anchor: number; head: number }>
    output: null
  }
  /** Ends the watch once the edits pushed so far are out. */
  'documents.close': { mode: 'call'; input: Readonly<{ session: string }>; output: null }
  /** Sends comments to the session's agent, which may start it. One `requestId` is delivered once. */
  'documents.comment': {
    mode: 'call'
    input: Readonly<{
      session: string
      version: number
      requestId: string
      comments: readonly RoamDocumentComment[]
    }>
    output: null
  }
}

/** The bridge's limits: UTF-8 bytes in a text, characters in a comment, comments in one send. */
export const ROAM_DOCUMENT_BYTES_MAX = 2 * 1024 * 1024
export const ROAM_COMMENT_MAX = 4000
export const ROAM_COMMENTS_MAX = 50
