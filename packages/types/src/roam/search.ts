/** One message that matches, addressed to its exact entry in the conversation. */
export type RoamMessageHit = Readonly<{
  session: string
  conversation: string
  entry: number
  role: 'assistant' | 'user'
  messageAt: number
  snippet: string
  place: Readonly<{
    title: string
    path: readonly Readonly<{ workspace: string; kind: string; name: string }>[]
  }>
}>

export type RoamSessionHit = Readonly<{
  session: string
  title: string
  path: readonly Readonly<{ workspace: string; name: string }>[]
  touchedAt: number | null
  attention: string
}>

type Found<Hit> = Readonly<{
  hits: readonly Hit[]
  /** More may match than are listed. */
  partial: boolean
}>

/** Roam's own index: it reads the person's access on every search and starts no session. */
export interface RoamSearchOps {
  'search.messages': {
    mode: 'call'
    input: { query: string; limit?: number }
    output: Found<RoamMessageHit>
  }
  'search.sessions': {
    mode: 'call'
    input: { query: string; limit?: number }
    output: Found<RoamSessionHit>
  }
}
