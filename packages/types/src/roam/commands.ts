/** What one person changed about a command's keys. */
export type RoamKeyChange = Readonly<{ add?: readonly string[]; remove?: readonly string[] }>

/** What the person may do to one session now, and whether it is working. */
export type RoamCommandScope = Readonly<{ may: readonly string[]; working: boolean }>

export interface RoamCommandOps {
  'commands.keys': {
    mode: 'watch'
    input: Record<never, never>
    event: Readonly<{ mine: Readonly<Record<string, unknown>>; pi: unknown; admin: unknown }>
  }
  /** Changes this app's own entries; `null` puts one back. */
  'commands.setKeys': {
    mode: 'call'
    input: { changes: Readonly<Record<string, RoamKeyChange | null>> }
    output: Readonly<Record<string, unknown>>
  }
  'commands.language': { mode: 'watch'; input: Record<never, never>; event: string | null }
  'commands.setLanguage': {
    mode: 'call'
    input: { language: string | null }
    output: string | null
  }
  'commands.scope': { mode: 'watch'; input: { session: string }; event: RoamCommandScope }
}
