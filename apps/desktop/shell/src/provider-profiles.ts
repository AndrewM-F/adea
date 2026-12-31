// Isolated provider accounts (adea#403): a second (third, …) subscription sign-in for a harness
// whose own command-line tool keeps its sign-in in a folder it can be pointed at. Each profile is a
// config home ADEA owns under `<data>/provider-profiles/<id>/` (0700), and the tool itself signs in
// there with its own browser flow:
//
// - Claude Code: `CLAUDE_CONFIG_DIR=<home> claude auth login`. Claude Code keeps the sign-in in
//   `<home>/.credentials.json` (Linux, Windows) or the macOS Keychain item
//   `Claude Code-credentials-<first 8 hex of sha256(<home>)>`, and the account in
//   `<home>/.claude.json` (`oauthAccount`).
// - Codex: `CODEX_HOME=<home> codex login`, with `cli_auth_credentials_store = "file"` written to
//   `<home>/config.toml` first, so the sign-in stays in `<home>/auth.json` and nowhere shared.
// - Gemini CLI (adea#450): `GEMINI_CLI_HOME=<home> gemini --acp` answers ACP `authenticate` with
//   its own "Log in with Google" browser flow (no consent prompt in ACP mode) and keeps the sign-in
//   in `<home>/.gemini/oauth_creds.json`, with `security.auth.selectedType` in
//   `<home>/.gemini/settings.json`. Every run under the profile gets
//   `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=false`, so the sign-in is never moved to the one
//   `gemini-cli-oauth` Keychain item every home would share. Gemini has no sign-out command:
//   removing the profile deletes the home, and with it the only copy of that sign-in.
//
// The machine's own sign-in (the "system default") is never read, copied, refreshed or rewritten
// here; a profile never leaves this machine; removing one asks the tool to sign itself out of that
// home (`claude auth logout`, `codex logout`) and then deletes the home. A family whose CLI has no
// such folder is not offered (capability gate): there is no profile to make for it.
//
// An account is the same account only when the provider's own ids say so (Claude's account and
// organization UUIDs, the ChatGPT user and account ids in Codex's id token). The key below is a
// digest of those ids, never of a display name or an email address, so two profiles signed in to
// one account are recognised as one and never counted twice; a profile whose ids cannot be read is
// `unverified` and matched with nothing.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileAtomicSync } from './atomic-file'
import { harnessFamilySpec } from './dev-runtime/discovery/families'
import { resolveExecutable } from './dev-runtime/discovery/probe'
import { defaultPathProbe } from './dev-runtime/discovery/source'

const PROVIDER_PROFILE_FAMILIES = ['claude-code', 'codex', 'gemini'] as const
export type ProviderProfileFamily = (typeof PROVIDER_PROFILE_FAMILIES)[number]

/** The environment variable each family's CLI reads its config home from. */
const HOME_ENV: Record<ProviderProfileFamily, string> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  gemini: 'GEMINI_CLI_HOME',
}
/**
 * What every run of a Gemini profile also gets: file storage for its sign-in, never the Keychain item
 * all homes share. The machine's own setting is not read or changed.
 */
const GEMINI_PROFILE_ENV = { GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false' } as const
const PROFILES_MAX = 16
const LABEL = /^[^\p{Cc}]{1,80}$/u
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const SIGN_OUT_TIMEOUT_MS = 30_000

type ProviderProfileRecord = Readonly<{
  id: string
  family: ProviderProfileFamily
  label: string
  createdAt: string
}>

export type ProviderAccountIdentity =
  | Readonly<{ state: 'verified'; accountKey: string }>
  | Readonly<{ state: 'unverified' }>

/** A profile as Settings shows it: no path, token or provider id ever leaves the host. */
type ProviderProfileView = ProviderProfileRecord &
  Readonly<{
    signedIn: boolean
    identity: ProviderAccountIdentity['state']
    /** Same account as the machine's own sign-in, proven by the provider's ids. */
    sameAsSystemDefault?: true
    /** Same account as an earlier profile, proven the same way. */
    sameAsProfileId?: string
    /** Runs that launched under this profile and have not ended. */
    activeRuns: number
  }>

type ProviderProfileError = Error & { code: string }
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code }) as ProviderProfileError
}

/** The stable, salted key of one provider account: equal across machines for the same ids. */
export function providerAccountKey(
  family: ProviderProfileFamily,
  ids: Readonly<{ user: string; org?: string }>
): string {
  return createHash('sha256')
    .update(`adea.provider-account.v1\n${family}\n${ids.org ?? ''}\n${ids.user}`)
    .digest('hex')
    .slice(0, 32)
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

function jwtClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== 'string') return undefined
  const part = token.split('.')[1]
  if (!part) return undefined
  try {
    return record(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
  } catch {
    return undefined
  }
}

function claudeIdentity(claudeJson: Record<string, unknown> | undefined): ProviderAccountIdentity {
  const account = record(claudeJson?.oauthAccount)
  const user = nonEmpty(account?.accountUuid)
  if (!user) return { state: 'unverified' }
  const org = nonEmpty(account?.organizationUuid)
  return {
    state: 'verified',
    accountKey: providerAccountKey('claude-code', { user, ...(org ? { org } : {}) }),
  }
}

/** Claude Code's account, from the `.claude.json` beside its sign-in. */
export function claudeAccountIdentity(claudeJsonPath: string): ProviderAccountIdentity {
  return claudeIdentity(readJson(claudeJsonPath))
}

function codexIdentity(auth: Record<string, unknown> | undefined): ProviderAccountIdentity {
  const tokens = record(auth?.tokens)
  const claims = jwtClaims(tokens?.id_token)
  // OpenAI keeps the ChatGPT ids in one namespaced claim object; find it by its fields rather than
  // by the namespace's spelling.
  const claimsAuth = Object.values(claims ?? {})
    .map(record)
    .find(
      (value) =>
        value !== undefined && ('chatgpt_user_id' in value || 'chatgpt_account_id' in value)
    )
  const user =
    nonEmpty(claimsAuth?.chatgpt_user_id) ?? nonEmpty(claimsAuth?.user_id) ?? nonEmpty(claims?.sub)
  if (!user) return { state: 'unverified' }
  const org = nonEmpty(claimsAuth?.chatgpt_account_id) ?? nonEmpty(tokens?.account_id)
  return {
    state: 'verified',
    accountKey: providerAccountKey('codex', { user, ...(org ? { org } : {}) }),
  }
}

/** Codex's ChatGPT account, from the id token in its `auth.json`. */
export function codexAccountIdentity(authJsonPath: string): ProviderAccountIdentity {
  return codexIdentity(readJson(authJsonPath))
}

function geminiIdentity(oauthCreds: Record<string, unknown> | undefined): ProviderAccountIdentity {
  const user = nonEmpty(jwtClaims(oauthCreds?.id_token)?.sub)
  return user
    ? { state: 'verified', accountKey: providerAccountKey('gemini', { user }) }
    : { state: 'unverified' }
}

/**
 * Gemini CLI's Google account, from the id token its sign-in keeps beside the access token. Google's
 * own subject id, never the cached email; a sign-in without an id token is `unverified`.
 */
export function geminiAccountIdentity(oauthCredsPath: string): ProviderAccountIdentity {
  return geminiIdentity(readJson(oauthCredsPath))
}

/** Where a Gemini CLI home keeps its Google sign-in. */
export function geminiOauthCredsPath(home: string): string {
  return join(home, '.gemini', 'oauth_creds.json')
}

/** The macOS Keychain item Claude Code keeps a non-default config home's sign-in in. */
export function claudeKeychainService(configHome: string): string {
  return `Claude Code-credentials-${createHash('sha256').update(configHome).digest('hex').slice(0, 8)}`
}

export type ProviderProfilesInput = Readonly<{
  /** `<data>/provider-profiles`. */
  root: string
  platform?: NodeJS.Platform
  now?: () => number
  /** Finds the family's own CLI; undefined when it is not installed. */
  findCli: (family: ProviderProfileFamily) => string | undefined
  /** Runs the CLI with a fixed argv and extra environment; resolves its exit code. */
  runCli: (
    argv: readonly string[],
    env: Readonly<Record<string, string>>,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<number>
  /**
   * Gemini CLI's sign-in: its ACP server started with the extra environment, asked to
   * `authenticate` with its Google login; resolves 0 once it signed in, else non-zero.
   */
  runAcpSignIn?: (
    cli: string,
    env: Readonly<Record<string, string>>,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<number>
  /** Whether a macOS Keychain item exists, without reading its secret (no prompt). */
  keychainHas?: (service: string) => Promise<boolean>
  /** Runs that launched under a profile and have not ended (refuses removal while any do). */
  activeRuns?: (profileId: string) => number
  /** The system default sign-in's account, for the "same account" note. */
  systemIdentity?: (family: ProviderProfileFamily) => ProviderAccountIdentity
}>

export type ProviderProfilesHost = Readonly<{
  families: readonly ProviderProfileFamily[]
  list(): Promise<readonly ProviderProfileView[]>
  get(id: string): ProviderProfileRecord | undefined
  /** Every profile with its config home, for the usage reader; empty when the store is unreadable. */
  sources(): readonly (ProviderProfileRecord & Readonly<{ home: string }>)[]
  add(input: Readonly<{ family: string; label: string }>): Promise<ProviderProfileView>
  /** One at a time: a new sign-in ends the one still waiting on the browser. */
  signIn(id: string): Promise<ProviderProfileView>
  /** Ends the account's open sign-in, which then resolves with the account as it was. */
  cancelSignIn(id: string): void
  remove(id: string): Promise<void>
  /** The config home a profile's CLI runs in (host-internal; never sent to a renderer). */
  homeOf(id: string): string
  /** The environment one launch under the profile receives; typed refusal otherwise. */
  launchEnv(id: string, family: string | undefined): Promise<Readonly<Record<string, string>>>
  identityOf(id: string): ProviderAccountIdentity
  signedIn(id: string): Promise<boolean>
}>

/** The family's own CLI on this machine, as harness discovery finds it. */
export function findProviderCli(family: ProviderProfileFamily): string | undefined {
  const spec = harnessFamilySpec(family)
  if (!spec) return undefined
  const found = resolveExecutable({ spec, env: process.env, probe: defaultPathProbe() })
  return found.found ? found.identity : undefined
}

function isProviderProfileFamily(value: unknown): value is ProviderProfileFamily {
  return (PROVIDER_PROFILE_FAMILIES as readonly unknown[]).includes(value)
}

export function createProviderProfiles(input: ProviderProfilesInput): ProviderProfilesHost {
  const platform = input.platform ?? process.platform
  const now = input.now ?? Date.now
  const storePath = join(input.root, 'profiles.json')
  const homeOf = (id: string) => {
    if (!ID.test(id)) fail('invalid_state', 'not a profile id')
    return join(input.root, id)
  }

  function load(): ProviderProfileRecord[] {
    // Only a missing file is an empty store. One that cannot be read is not: the next save would
    // drop every account from the list and leave its sign-in behind in a home nothing names.
    if (!existsSync(storePath)) return []
    const stored = readJson(storePath)
    if (!stored || stored.schemaVersion !== 1 || !Array.isArray(stored.profiles))
      return fail('corrupt_state', 'the provider profile store is unreadable')
    return stored.profiles.map((entry) => {
      const item = record(entry)
      if (
        !item ||
        typeof item.id !== 'string' ||
        !ID.test(item.id) ||
        !isProviderProfileFamily(item.family) ||
        typeof item.label !== 'string' ||
        !LABEL.test(item.label) ||
        typeof item.createdAt !== 'string'
      )
        return fail('corrupt_state', 'the provider profile store is unreadable')
      return { id: item.id, family: item.family, label: item.label, createdAt: item.createdAt }
    })
  }
  function save(profiles: readonly ProviderProfileRecord[]): void {
    mkdirSync(input.root, { recursive: true, mode: 0o700 })
    writeFileAtomicSync(storePath, `${JSON.stringify({ schemaVersion: 1, profiles })}\n`)
  }
  function get(id: string): ProviderProfileRecord | undefined {
    return load().find((profile) => profile.id === id)
  }
  function need(id: string): ProviderProfileRecord {
    return get(id) ?? fail('not_found', 'no such provider profile on this machine')
  }

  /** Accounts being removed: their sign-out can take a while, and nothing may start in the home. */
  const removing = new Set<string>()
  function refuseWhileRemoving(id: string): void {
    if (removing.has(id)) fail('invalid_state', 'this account is being removed')
  }

  type SignInState = Readonly<{
    signedIn: boolean
    identity(): ProviderAccountIdentity
  }>
  const unverified: ProviderAccountIdentity = { state: 'unverified' }

  /**
   * One profile's sign-in state and account identity from a single read of its own sign-in file.
   * `identity` is lazy so a launch check or a signed-out listing does not decode a token it ignores.
   */
  async function signInState(profile: ProviderProfileRecord): Promise<SignInState> {
    const home = homeOf(profile.id)
    if (profile.family === 'codex') {
      const auth = readJson(join(home, 'auth.json'))
      const tokens = record(auth?.tokens)
      return {
        signedIn: typeof tokens?.access_token === 'string',
        identity: () => codexIdentity(auth),
      }
    }
    if (profile.family === 'gemini') {
      const creds = readJson(geminiOauthCredsPath(home))
      return {
        signedIn:
          typeof creds?.refresh_token === 'string' || typeof creds?.access_token === 'string',
        identity: () => geminiIdentity(creds),
      }
    }
    const claudeJson = () => readJson(join(home, '.claude.json'))
    if (existsSync(join(home, '.credentials.json')))
      return { signedIn: true, identity: () => claudeIdentity(claudeJson()) }
    if (platform !== 'darwin') return { signedIn: false, identity: () => unverified }
    if (
      input.keychainHas &&
      (await input.keychainHas(claudeKeychainService(home)).catch(() => false))
    )
      return { signedIn: true, identity: () => claudeIdentity(claudeJson()) }
    // The Keychain item's name is Claude Code's own detail and could change; the account it writes
    // to `<home>/.claude.json` on sign-in (and clears on sign-out) says the same thing.
    const identity = claudeIdentity(claudeJson())
    return { signedIn: identity.state === 'verified', identity: () => identity }
  }

  async function signedInAt(profile: ProviderProfileRecord): Promise<boolean> {
    return (await signInState(profile)).signedIn
  }
  function identityOf(id: string): ProviderAccountIdentity {
    const profile = need(id)
    const home = homeOf(id)
    if (profile.family === 'gemini') return geminiAccountIdentity(geminiOauthCredsPath(home))
    return profile.family === 'codex'
      ? codexAccountIdentity(join(home, 'auth.json'))
      : claudeAccountIdentity(join(home, '.claude.json'))
  }

  async function list(): Promise<ProviderProfileView[]> {
    const views: ProviderProfileView[] = []
    const seen = new Map<string, string>()
    const system = new Map<ProviderProfileFamily, string | undefined>()
    for (const profile of load()) {
      // One store read for the list and one credential read per profile, not one of each per profile.
      const state = await signInState(profile)
      const signedIn = state.signedIn
      const identity = signedIn ? state.identity() : unverified
      let sameAsSystemDefault = false
      let sameAsProfileId: string | undefined
      if (identity.state === 'verified') {
        if (!system.has(profile.family)) {
          const own = input.systemIdentity?.(profile.family)
          system.set(profile.family, own?.state === 'verified' ? own.accountKey : undefined)
        }
        sameAsSystemDefault = system.get(profile.family) === identity.accountKey
        sameAsProfileId = seen.get(identity.accountKey)
        if (!sameAsProfileId) seen.set(identity.accountKey, profile.id)
      }
      views.push({
        ...profile,
        signedIn,
        identity: signedIn ? identity.state : 'unverified',
        ...(sameAsSystemDefault ? { sameAsSystemDefault: true as const } : {}),
        ...(sameAsProfileId ? { sameAsProfileId } : {}),
        activeRuns: input.activeRuns?.(profile.id) ?? 0,
      })
    }
    return views
  }
  async function view(id: string): Promise<ProviderProfileView> {
    return (await list()).find((entry) => entry.id === id) ?? fail('not_found', 'profile is gone')
  }

  async function add(request: Readonly<{ family: string; label: string }>) {
    if (!isProviderProfileFamily(request.family))
      fail('capability_unavailable', 'this harness has no separate account sign-in')
    const family = request.family as ProviderProfileFamily
    const label = typeof request.label === 'string' ? request.label.trim() : ''
    if (!LABEL.test(label)) fail('invalid_state', 'a profile name is 1 to 80 characters')
    const profiles = load()
    if (profiles.length >= PROFILES_MAX) fail('limit_exceeded', 'at most 16 provider profiles')
    if (
      profiles.some(
        (profile) =>
          profile.family === family && profile.label.toLowerCase() === label.toLowerCase()
      )
    )
      fail('name_collision', 'a profile of this harness already has that name')
    const profile: ProviderProfileRecord = {
      id: randomUUID(),
      family,
      label,
      createdAt: new Date(now()).toISOString(),
    }
    const home = homeOf(profile.id)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    // Codex may otherwise keep the sign-in in the OS keyring, shared by every home.
    if (family === 'codex')
      writeFileSync(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n', {
        mode: 0o600,
      })
    // Gemini CLI sends usage statistics unless its settings say not to, and has no environment
    // switch for it; this home is ADEA's own, so its settings start with them off (docs/privacy.md).
    if (family === 'gemini') {
      mkdirSync(join(home, '.gemini'), { recursive: true, mode: 0o700 })
      writeFileSync(
        join(home, '.gemini', 'settings.json'),
        `${JSON.stringify({ privacy: { usageStatisticsEnabled: false } }, null, 2)}\n`,
        { mode: 0o600 }
      )
    }
    save([...profiles, profile])
    return view(profile.id)
  }

  /**
   * The tool signs itself out of this home (on macOS that removes its own Keychain item), then the
   * home goes; the machine's own sign-in lives elsewhere and is never touched. Gemini has no
   * sign-out command: its sign-in is a file in the home.
   */
  async function signOutHome(profile: ProviderProfileRecord) {
    const cli = input.findCli(profile.family)
    if (cli && profile.family !== 'gemini' && (await signedInAt(profile)))
      await input
        .runCli(
          profile.family === 'codex' ? [cli, 'logout'] : [cli, 'auth', 'logout'],
          { [HOME_ENV[profile.family]]: homeOf(profile.id) },
          SIGN_OUT_TIMEOUT_MS
        )
        .catch(() => undefined)
  }
  const deleteHome = (id: string) => rmSync(homeOf(id), { recursive: true, force: true })

  /** Nothing says that a person closed the browser, so an abandoned sign-in stays open until then. */
  let openSignIn: { id: string; abort: AbortController; ended: Promise<void> } | undefined
  const cancelSignIn = (id: string) => {
    if (openSignIn?.id === id) openSignIn.abort.abort()
  }

  /** Runs the family's sign-in; an account removed meanwhile keeps nothing of it. */
  async function whileKept(
    profile: ProviderProfileRecord,
    run: (signal: AbortSignal) => Promise<number>
  ) {
    const before = openSignIn
    before?.abort.abort()
    const abort = new AbortController()
    const ended = Promise.withResolvers<void>()
    openSignIn = { id: profile.id, abort, ended: ended.promise }
    let exitCode = 0
    try {
      // The tool's local callback port is free again only once it has ended.
      if (before) await before.ended
      if (!abort.signal.aborted) exitCode = await run(abort.signal)
    } finally {
      ended.resolve()
      if (!get(profile.id)) {
        await signOutHome(profile)
        deleteHome(profile.id)
      }
    }
    if (exitCode !== 0 && !abort.signal.aborted && get(profile.id))
      fail('auth_required', 'The sign-in did not finish. Try again.')
  }

  async function signIn(id: string) {
    const profile = need(id)
    refuseWhileRemoving(id)
    const cli = input.findCli(profile.family)
    if (!cli) fail('capability_unavailable', 'the harness is not installed on this machine')
    const env = { [HOME_ENV[profile.family]]: homeOf(id) }
    if (profile.family === 'gemini') {
      if (!input.runAcpSignIn)
        fail('capability_unavailable', 'Gemini CLI sign-in is not available on this machine')
      await whileKept(profile, (signal) =>
        input.runAcpSignIn!(cli!, { ...env, ...GEMINI_PROFILE_ENV }, SIGN_IN_TIMEOUT_MS, signal)
      )
      return view(id)
    }
    const argv = profile.family === 'codex' ? [cli!, 'login'] : [cli!, 'auth', 'login']
    await whileKept(profile, (signal) => input.runCli(argv, env, SIGN_IN_TIMEOUT_MS, signal))
    return view(id)
  }

  async function remove(id: string) {
    const profile = need(id)
    if ((input.activeRuns?.(id) ?? 0) > 0)
      fail('invalid_state', 'a session is still running under this account; end it first')
    refuseWhileRemoving(id)
    removing.add(id)
    cancelSignIn(id)
    try {
      await signOutHome(profile)
      // The home first: stopped in between, or refused (a file still open on Windows), the account
      // stays listed and can be removed again. The other way round its sign-in stays here unseen.
      deleteHome(id)
      save(load().filter((entry) => entry.id !== id))
    } finally {
      removing.delete(id)
    }
  }

  async function launchEnv(
    id: string,
    family: string | undefined
  ): Promise<Readonly<Record<string, string>>> {
    const profile = need(id)
    if (profile.family !== family)
      fail('identity_mismatch', 'this account belongs to another harness')
    refuseWhileRemoving(id)
    const home = homeOf(id)
    // Never started signed out: the CLI would open its own sign-in inside the session's terminal.
    if (!existsSync(home) || !(await signedInAt(profile)))
      fail('auth_required', 'this account is signed out; sign in again under Providers')
    return {
      [HOME_ENV[profile.family]]: home,
      ...(profile.family === 'gemini' ? GEMINI_PROFILE_ENV : {}),
    }
  }

  return {
    families: PROVIDER_PROFILE_FAMILIES,
    list,
    get,
    sources: () => {
      try {
        return load().map((profile) => ({ ...profile, home: homeOf(profile.id) }))
      } catch {
        return []
      }
    },
    add,
    signIn,
    cancelSignIn,
    remove,
    homeOf,
    launchEnv,
    identityOf,
    signedIn: (id) => signedInAt(need(id)),
  }
}
