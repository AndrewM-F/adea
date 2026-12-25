/*
 * What the documents view decides without drawing: the words for a refusal, the name a download
 * gets, and where comments that were not sent yet belong while the text changes under them.
 */
import type { RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import type { RoamDocumentComment, RoamDocumentOps } from '@adea-ai/types/roam/documents'

import { keptFields } from './left'

export type RoamDocumentsConnection = RoamConnection<RoamDocumentOps>

const codeOf = (error: unknown): Partial<Pick<RoamError, 'code' | 'reason'>> =>
  typeof error === 'object' && error !== null ? (error as RoamError) : {}

/** Why something did not happen, for a toast; `what` names it: "The document could not be renamed". */
export function documentProblem(what: string, error: unknown): string {
  const { code, reason } = codeOf(error)
  if (reason === 'workspace_spend_unavailable')
    return 'Comments start the agent. That needs an agent on your own account.'
  switch (code) {
    case 'forbidden':
      return `${what}: you are not allowed to.`
    case 'not_found':
      return `${what}: it is no longer there.`
    case 'conflict':
      return `${what}: that name is taken.`
    case 'too_large':
      return `${what}: it is larger than 2 MB.`
    case 'unavailable':
    case 'off':
      return `${what}: Pi Roam is not running.`
    default:
      return `${what}. Try again.`
  }
}

/** The end of an open document that opening again cannot mend. */
export const endedForGood = (error: unknown): boolean => {
  const { code } = codeOf(error)
  return code === 'forbidden' || code === 'not_found'
}

export const isStale = (error: unknown): boolean => codeOf(error).code === 'stale'

export function downloadName(name: string): string {
  // Characters no file system takes, control characters among them.
  const safe = [...name]
    .map((char) => (char < ' ' || '\\/:*?"<>|'.includes(char) ? '-' : char))
    .join('')
    .trim()
    .replace(/^\.+/, '')
  const base = safe || 'Document'
  return /\.(?:md|markdown)$/i.test(base) ? base : `${base}.md`
}

export function downloadMarkdown(name: string, markdown: string): void {
  const href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = href
  link.download = downloadName(name)
  link.click()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}

/** A comment written here and not sent. `quote` is the text it was written on; without one it is
 * about the whole document. */
export type CommentDraft = Readonly<{
  id: string
  text: string
  quote?: string
  from?: number
  to?: number
}>

type Mapping = Readonly<{ mapPos(position: number, assoc?: number): number }>

/** The drafts after a change. One whose text is gone keeps its quote and has no place any more. */
export function mapDrafts(
  drafts: readonly CommentDraft[],
  changes: Mapping
): readonly CommentDraft[] {
  return drafts.map((draft) => {
    if (draft.from === undefined || draft.to === undefined) return draft
    const from = changes.mapPos(draft.from, 1)
    const to = changes.mapPos(draft.to, -1)
    if (from < to) return { ...draft, from, to }
    const { from: _from, to: _to, ...rest } = draft
    return rest
  })
}

/** What was written about a document and not sent, with the id of a send that got no answer. */
export type KeptComments = Readonly<{
  drafts: readonly (CommentDraft & Readonly<{ about?: string }>)[]
  said?: string
  request?: Readonly<{ id: string; drafts: string }>
}>

export function readKeptComments(kept: unknown): KeptComments | undefined {
  const { drafts, said, request } = keptFields(kept)
  if (!Array.isArray(drafts)) return undefined
  const { id, drafts: which } = keptFields(request)
  return {
    drafts: drafts.filter((each) => {
      const draft = keptFields(each)
      return typeof draft['id'] === 'string' && typeof draft['text'] === 'string'
    }),
    ...(typeof said === 'string' ? { said } : {}),
    ...(typeof id === 'string' && typeof which === 'string'
      ? { request: { id, drafts: which } }
      : {}),
  }
}

/** Kept comments on the document as it reads now: each at its text, the nearest to where it was. */
export const placeKept = (
  drafts: KeptComments['drafts'],
  document: string
): readonly CommentDraft[] =>
  drafts.map(({ id, text, quote, from, about }) => {
    if (typeof quote !== 'string') return { id, text }
    if (!about || typeof from !== 'number') return { id, text, quote }
    const before = document.lastIndexOf(about, from)
    const after = document.indexOf(about, from)
    const at = before < 0 || (after >= 0 && after - from < from - before) ? after : before
    return { id, text, quote, ...(at < 0 ? {} : { from: at, to: at + about.length }) }
  })

/** Roam tells the agent that the text of a comment without a place was deleted, so one about the
 * whole document names all of it. */
export const toComment = (
  { text, quote, from, to }: CommentDraft,
  length: number
): RoamDocumentComment => {
  if (quote === undefined && length > 0) return { from: 0, to: length, text }
  return from === undefined || to === undefined ? { text } : { from, to, text }
}
