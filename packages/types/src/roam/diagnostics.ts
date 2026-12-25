// What a Roam session's model and tool calls cost in time and tokens. It holds no words, arguments,
// results or paths, and it is not the spend ledger.
export type RoamUsage = Readonly<{
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  estimatedUsd: number
}>

type Span = Readonly<{
  /** The same after every restart. */
  span: string
  entry: number
  startedAt: number | null
  durationMs: number | null
  failed: boolean
}>

export type RoamModelSpan = Span &
  Readonly<{
    kind: 'model'
    provider: string | null
    model: string | null
    /** The provider's own id, which a Control Plane receipt can be matched to. */
    responseId: string | null
    stopReason: string | null
    usage: RoamUsage
  }>
export type RoamToolSpan = Span & Readonly<{ kind: 'tool'; tool: string | null }>

export type RoamDiagnostics = Readonly<{
  session: string
  conversation: string
  state: 'working' | 'idle'
  totals: readonly (RoamUsage & Readonly<{ model: string }>)[]
  /** Oldest first. */
  spans: readonly (RoamModelSpan | RoamToolSpan)[]
  /** Pass it as `before` for the calls before these; null when there are none. */
  before: number | null
}>

type Query = Readonly<{ session: string; conversation?: string; before?: number }>

export interface RoamDiagnosticsOps {
  'diagnostics.session': { mode: 'call'; input: Query; output: RoamDiagnostics }
  'diagnostics.watch': { mode: 'watch'; input: Query; event: RoamDiagnostics }
}
