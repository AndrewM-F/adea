/** One provider Roam knows. Without `signIn` it takes a key only. */
export type RoamProviderChoice = Readonly<{
  type: string
  name: string
  key: boolean
  signIn: boolean
}>

/** Roam keeps the key to everything it saved in a file beside its data. While that file is gone, or
 * is one Roam refuses, no saved key or sign-in opens and none can be added. Putting it right is
 * enough; nothing is lost. `file` is null when it was never seen. */
export type RoamVaultProblem = Readonly<{ problem: 'missing' | 'unreadable'; file: string | null }>

/** One provider this place's conversations can use. Nothing here tells any part of a key. */
export type RoamProvider = Readonly<{
  provider: string
  type: string
  name: string
  method: string
  /** Whether a key or a sign-in is there. */
  set: boolean
  signInAgain: boolean
  /** It is saved, but Roam can't open it: see `vault`. An older bridge doesn't tell. */
  unreadable?: boolean
  /** A config file on this computer manages it, so it can't be changed here. */
  configFile: boolean
  can: Readonly<{ replace: boolean; remove: boolean }>
}>

export type RoamProviderSignIn =
  | Readonly<{
      state: 'working'
      attempt: string
      url: string | null
      /** To type on the page `url` opens. */
      code: string | null
      prompt: Readonly<{
        prompt: string
        type: 'text' | 'secret' | 'select' | 'manual_code'
        ask: string | null
        options: readonly string[]
      }> | null
    }>
  | Readonly<{ state: 'signed_in'; provider: string }>

/** A key Adea itself keeps on this computer, for what still runs on the Pi host. */
export type RoamSavedKey = Readonly<{ credentialId: string; type: string; connectorRef: string }>

type InPlace = Readonly<{ workspace?: string }>
type Target = InPlace & Readonly<{ type: string; replace?: string }>
type Nothing = Readonly<Record<string, never>>

/** The person's own provider keys in Roam's store. Only this computer's own window can use these:
 * another device gets `forbidden`/`this_computer_only`. */
export interface RoamProviderOps {
  'providers.choices': { mode: 'call'; input: Nothing; output: readonly RoamProviderChoice[] }
  'providers.watch': {
    mode: 'watch'
    input: InPlace
    event: Readonly<{ providers: readonly RoamProvider[]; vault?: RoamVaultProblem | null }>
  }
  /** `conflict`/`exists` when it is there already, `refused`/`more_than_key` when a key won't do,
   * `refused` with `pi.secrets.key-missing` or `pi.secrets.access-denied` while `vault` is set. */
  'providers.setKey': {
    mode: 'call'
    input: Target & Readonly<{ key: string }>
    output: Readonly<{ provider: string }>
  }
  /** Ends after `signed_in`. Stop it with `cancelSignIn`: Roam goes on when only the watch stops. */
  'providers.signIn': { mode: 'watch'; input: Target; event: RoamProviderSignIn }
  'providers.answerSignIn': {
    mode: 'call'
    input: Readonly<{ prompt: string; value: string }>
    output: null
  }
  'providers.cancelSignIn': { mode: 'call'; input: Readonly<{ attempt: string }>; output: null }
  'providers.remove': {
    mode: 'call'
    input: InPlace & Readonly<{ provider: string }>
    output: null
  }
  /** Answered by the desktop, not by Roam. */
  'providers.saved': { mode: 'call'; input: Nothing; output: readonly RoamSavedKey[] }
  /** Copies one saved key into Roam, on this computer. The saved key stays; its secret never comes
   * to the window. */
  'providers.copyKey': {
    mode: 'call'
    input: InPlace & Readonly<{ credentialId: string; replace?: string }>
    output: Readonly<{ provider: string }>
  }
}
