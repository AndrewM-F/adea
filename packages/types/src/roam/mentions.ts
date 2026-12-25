// What `@` offers in a Roam conversation, and the part a message carries for a mention.

export type RoamMentionPart = Readonly<{
  kind: 'mention'
  /** Roam's own name for what is mentioned, such as `pi.files.file`. */
  type: string
  subject: unknown
  label: string
}>

export type RoamMentionGroup = 'people' | 'things' | 'files' | 'sessions' | 'places'

export type RoamMentionSuggestion = Readonly<{
  group: RoamMentionGroup
  /** Goes into the message unchanged. */
  part: RoamMentionPart
  hint?: string
  score: number
}>

export interface RoamMentionsOps {
  'mentions.search': {
    mode: 'call'
    input: Readonly<{
      workspace?: string
      query: string
      /** Where the conversation works. Without it no files are looked for. */
      location?: Readonly<{ machine: string; folder: string }>
    }>
    output: Readonly<{
      suggestions: readonly RoamMentionSuggestion[]
      /** The groups that could not be read. */
      failed: readonly RoamMentionGroup[]
    }>
  }
  /** Whether the session's agent can read each mention now, in order. */
  'mentions.check': {
    mode: 'call'
    input: Readonly<{ session: string; conversation: string; mentions: readonly RoamMentionPart[] }>
    output: readonly ('readable' | 'unavailable')[]
  }
  'mentions.people': {
    mode: 'watch'
    input: Readonly<{ workspace?: string }>
    event: readonly Readonly<{ person: string; name: string }>[]
  }
}

/** The part that sends an uploaded file, or one already on the machine, with a message. */
export function roamFileMention(machine: string, path: string, label: string): RoamMentionPart {
  return { kind: 'mention', type: 'pi.files.file', subject: { machine, path }, label }
}
