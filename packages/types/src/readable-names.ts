// Names Adea stored before a workspace began to seal them, on their way to being sealed
// (docs/specs/sealed-names.md, "Names from before").

/** One record that still holds readable texts, with only those texts. */
export type ReadableNames = Readonly<
  { id: string; version: number } & (
    | { kind: 'channel'; title: string }
    | {
        kind: 'task'
        title?: string
        objective?: string
        followUps?: readonly Readonly<{ id: string; title: string }>[]
      }
    | {
        kind: 'artifact'
        filename?: string
        /** What the artifact says of where it came from; sealed together, as one text. */
        details?: Readonly<Record<string, string>>
      }
  )
>

/** One page of them, and where the next one starts; null after the last. */
export type ReadableNamesPage = Readonly<{ records: readonly ReadableNames[]; next: string | null }>

/** The same record with every text sealed for it. */
export type ResealedNames = Readonly<{
  kind: ReadableNames['kind']
  id: string
  version: number
  title?: string
  objective?: string
  followUps?: readonly Readonly<{ id: string; title: string }>[]
  filename?: string
  details?: string
}>

/** The most records in one page, and in one write. */
export const READABLE_NAMES_PAGE = 10
