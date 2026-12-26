// M10 #30: the supported local harness family registry.
//
// The closed supported-family table translates Orca's `src/shared/tui-agent.ts`
// shape (one closed registry of launchable coding agents) into a per-family
// detection/probe/eligibility spec, and carries Zeron's per-driver observation
// semantics (existence-only install probes, fixed-argv version probes, and
// existence-only auth markers that never read or modify native configuration).
//
// A family spec declares HOW to observe an installation; it never grants
// authority. Discovery distinguishes observation from enablement: a discovered
// installation is reported, never auto-enabled, and a missing/broken one is
// reported as a classified diagnostic instead of being silently dropped.
import type { HarnessProtocol } from './types'

type HarnessFamilyId =
  | 'claude-code'
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | 'cursor'
  | 'kiro'
  | 'devin'
  | 'hermes'
  | 'kilo'
  | 'gemini'
  | 'qwen'
  | 'goose'
  | 'copilot'
  | 'auggie'

/**
 * Where a family's launchable models come from, in order of trust: the CLI's own listing, else a
 * curated list for a CLI that has none. A family with neither reports no models.
 * - `codex-catalog`: `codex debug models`, the offline JSON catalog Codex ships (entries it lists).
 * - `pi-table`: `pi --list-models`, a table of `provider model ...` rows; offered as `provider/model`.
 * - `lines`: `opencode models`, one `provider/model` per line, the name `--model` takes.
 * - `acp`: a harness with no listing command of its own, served over ACP: the models its
 *   `session/new` answer offers (`models.availableModels`, or a `model` config option).
 * - `curated`: Claude Code has no listing command, so its `--model` aliases are fixed here.
 */
export type HarnessModelSource =
  | Readonly<{
      kind: 'cli'
      argv: readonly string[]
      /** Extra environment for the listing child, never a credential. */
      env?: Readonly<Record<string, string>>
      format: 'codex-catalog' | 'pi-table' | 'lines'
    }>
  | Readonly<{
      kind: 'acp'
      argv: readonly string[]
      /** Extra environment for the probe child (the family's `childEnv`), never a credential. */
      env?: Readonly<Record<string, string>>
    }>
  | Readonly<{ kind: 'curated'; models: readonly Readonly<{ id: string; displayName: string }>[] }>

/**
 * A separate ACP server for a harness that has no ACP mode of its own (Pi's is `pi-acp`, which runs
 * `pi --mode rpc` and speaks ACP over stdio). Found the way the harness is: an override, then PATH,
 * then known directories; `scripts` are HOME-relative entry files of an unpacked checkout or a
 * local install, run with Adea's own Bun so the adapter needs no Node on the app's PATH.
 */
export type HarnessAcpAdapterSpec = Readonly<{
  executableNames: readonly string[]
  envOverride: string
  homeRelativePaths: readonly string[]
  absolutePaths: readonly string[]
  scripts: readonly string[]
  /** The adapter's environment variable that names the harness executable it should run. */
  harnessCommandEnv?: string
}>

export type HarnessFamilySpec = Readonly<{
  family: HarnessFamilyId
  displayName: string
  /** Executable simple names tried inside every candidate directory. */
  executableNames: readonly string[]
  protocol: HarnessProtocol
  /** Adea-owned env override naming an explicit executable (tests, overrides). */
  envOverride: string
  /** HOME-relative directories probed after PATH (last-resort install spots). */
  homeRelativePaths: readonly string[]
  /** Fixed absolute directories probed last. */
  absolutePaths: readonly string[]
  /**
   * Folders inside a macOS app that ship this harness's CLI (`ChatGPT.app/Contents/Resources/
   * codex-cli/bin`). Looked for in /Applications, ~/Applications and one folder below either, after
   * every standalone install, so a CLI the person installed themselves always wins.
   */
  appBundlePaths?: readonly string[]
  /** Fixed version-probe argv appended after the executable path. */
  versionArgv: readonly string[]
  /**
   * HOME-relative existence-only auth markers. Presence classifies
   * `auth: 'ready'`, absence `auth: 'required'`; the contents are never read.
   * An empty list classifies `auth: 'unknown'` unless a vault reference says
   * otherwise.
   */
  authMarkers: readonly string[]
  /**
   * macOS Keychain items (by service name) that mean the harness is signed in, for a harness that
   * keeps its sign-in there instead of in a marker file. Only the item's existence is checked; its
   * secret is never read, so no Keychain prompt appears.
   */
  authKeychainServices?: readonly string[]
  /**
   * The harness signs in by itself (in its terminal, or through ACP `authenticate`) and keeps no
   * marker Adea can observe: it classifies `auth: 'ready'` so it is offered, and its own first run
   * asks for the sign-in it needs.
   */
  selfManagedAuth?: boolean
  /**
   * For a harness with several ways to sign in, any one of which is enough (Gemini CLI: its Google
   * sign-in file, an API key in the environment, a `.env` beside its settings). Existence only:
   * files are looked for under `homeEnv` (else HOME) and never opened, and an environment variable
   * counts when it is set, its value never read. `dataFiles` are looked for the same way in the
   * user's data folder (XDG_DATA_HOME, else ~/.local/share). None present classifies
   * `auth: 'required'`; the Keychain items in `authKeychainServices` are checked after these.
   */
  authAnyOf?: Readonly<{
    homeEnv?: string
    files: readonly string[]
    dataFiles?: readonly string[]
    env: readonly string[]
  }>
  /** Declared capabilities implied by protocol and driver support. */
  capabilities: readonly string[]
  /**
   * Capabilities the harness has only when Adea drives it through its lane (its own ACP server,
   * its ACP adapter, or its structured stream), so they are declared only when that lane is
   * available. `usage` is reported only when the lane maps the harness's own usage figures;
   * `cancel_confirmed` only when closing the lane waits for the harness process to stop.
   */
  laneCapabilities?: readonly string[]
  /** Session operations the family is known to support once connected. */
  sessionOperations: readonly string[]
  entitlementHints: readonly string[]
  limitations: readonly string[]
  /** Capabilities that must be present for the connection to be eligible. */
  requiredCapabilities: readonly string[]
  /** A lane driver can drive this harness (its own ACP server, or its structured stdio stream). */
  acpServer?: boolean
  /** The arguments that start the harness's own ACP server over stdio (`opencode acp`). */
  acpArgv?: readonly string[]
  /** A separate ACP server that drives this harness, when one is installed. */
  acpAdapter?: HarnessAcpAdapterSpec
  /** Inclusive minimum supported version; unset accepts every parseable one. */
  minimumVersion?: string
  /** How this family's models are read; unset reports none. */
  modelSource?: HarnessModelSource
  /**
   * The npm package that ships this harness. An npm, bun or pnpm install names its own package by
   * its path; this covers the vendor's standalone installer, whose versions follow the package.
   */
  npmPackage?: string
  /** The harness's own update subcommand, as its `--help` names it (`claude update`). */
  selfUpdateArgv?: readonly string[]
  /** The vendor feed naming the newest build, for a harness with no npm package. */
  vendorLatest?: 'cursor'
  /**
   * Environment set on every ACP child of this harness that Adea starts (its model probe and its
   * sessions) and on no other process: the harness's documented telemetry opt-out. Adea sends no
   * telemetry (docs/privacy.md), so a harness it starts by itself must not either. It is scoped to
   * the child, never set on the shell's own environment, so other harnesses are untouched.
   */
  childEnv?: Readonly<Record<string, string>>
}>

// Capability names are stable strings, not authority: launch-time revalidation
// rechecks everything it depends on. `native`/`acp`/`pty` mirror the protocol.
const NATIVE_SESSION_OPERATIONS = ['session.new', 'session.resume'] as const

const nativeHarnessSpecs: readonly HarnessFamilySpec[] = [
  {
    family: 'claude-code',
    displayName: 'Claude Code',
    executableNames: ['claude'],
    protocol: 'native',
    envOverride: 'ADEA_HARNESS_CLAUDE_CODE_EXECUTABLE',
    homeRelativePaths: ['.claude/local', '.local/bin'],
    absolutePaths: ['/opt/homebrew/bin', '/usr/local/bin'],
    versionArgv: ['--version'],
    authMarkers: ['.claude/.credentials.json'],
    // On macOS Claude Code keeps its sign-in in the Keychain, not in the file above.
    authKeychainServices: ['Claude Code-credentials'],
    capabilities: ['native', 'models', 'slash_commands', 'resume'],
    // The stream driver waits for Claude to exit when a run is stopped. It does not map Claude's
    // usage figures, so no `usage`.
    laneCapabilities: ['cancel_confirmed'],
    sessionOperations: [...NATIVE_SESSION_OPERATIONS, 'session.list'],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: ['history_is_native_not_adea'],
    requiredCapabilities: ['native'],
    acpServer: true,
    npmPackage: '@anthropic-ai/claude-code',
    selfUpdateArgv: ['update'],
    // `claude --help` names these aliases for `--model`; the CLI has no command that lists models.
    modelSource: {
      kind: 'curated',
      models: [
        { id: 'fable', displayName: 'Fable' },
        { id: 'opus', displayName: 'Opus' },
        { id: 'sonnet', displayName: 'Sonnet' },
        { id: 'haiku', displayName: 'Haiku' },
      ],
    },
  },
  {
    family: 'codex',
    displayName: 'Codex',
    executableNames: ['codex'],
    protocol: 'native',
    envOverride: 'ADEA_HARNESS_CODEX_EXECUTABLE',
    homeRelativePaths: ['.local/bin'],
    absolutePaths: ['/opt/homebrew/bin', '/usr/local/bin'],
    // The ChatGPT desktop app ships the Codex CLI.
    appBundlePaths: ['ChatGPT.app/Contents/Resources/codex-cli/bin'],
    versionArgv: ['--version'],
    authMarkers: ['.codex/auth.json'],
    capabilities: ['native', 'models', 'resume'],
    sessionOperations: [...NATIVE_SESSION_OPERATIONS],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: ['history_is_native_not_adea'],
    requiredCapabilities: ['native'],
    modelSource: { kind: 'cli', argv: ['debug', 'models'], format: 'codex-catalog' },
    npmPackage: '@openai/codex',
  },
  {
    family: 'opencode',
    displayName: 'OpenCode',
    executableNames: ['opencode'],
    protocol: 'native',
    envOverride: 'ADEA_HARNESS_OPENCODE_EXECUTABLE',
    homeRelativePaths: ['.local/bin'],
    absolutePaths: ['/opt/homebrew/bin', '/usr/local/bin'],
    versionArgv: ['--version'],
    authMarkers: [],
    // OpenCode 1 keeps its sign-ins in `auth.json`. OpenCode 2 keeps them in its database and never
    // writes that file. The database only shows that OpenCode has run, so one that has run and is
    // not signed in is offered too, and asks for the sign-in itself.
    authAnyOf: {
      files: [],
      dataFiles: ['opencode/auth.json', 'opencode/opencode.db'],
      env: ['OPENCODE_API_KEY'],
    },
    capabilities: ['native', 'models', 'slash_commands', 'resume'],
    // The ACP driver waits for OpenCode to exit when a run is stopped. Whether OpenCode sends ACP
    // usage updates is unverified here, so no `usage`.
    laneCapabilities: ['cancel_confirmed'],
    sessionOperations: [...NATIVE_SESSION_OPERATIONS, 'session.list'],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: ['history_is_native_not_adea'],
    requiredCapabilities: ['native'],
    acpServer: true,
    acpArgv: ['acp'],
    npmPackage: 'opencode-ai',
    selfUpdateArgv: ['upgrade'],
    // `opencode models` lists the configured providers' models as `provider/model`, the name its
    // `--model` flag and its ACP `session/set_model` take (checked against opencode 1.19).
    modelSource: { kind: 'cli', argv: ['models'], format: 'lines' },
  },
  {
    family: 'pi',
    displayName: 'Pi',
    executableNames: ['pi'],
    protocol: 'native',
    envOverride: 'ADEA_HARNESS_PI_EXECUTABLE',
    // Pi's official installer links `pi` from the first of these on PATH, else `~/.pi/agent/bin`.
    homeRelativePaths: ['.local/bin', '.pi/agent/bin', 'bin', '.bin', 'local/bin'],
    absolutePaths: ['/opt/homebrew/bin', '/usr/local/bin'],
    versionArgv: ['--version'],
    // Pi keeps its provider sign-ins in its own agent directory. Like the other
    // families, only the file's existence is observed (#254); without a marker a
    // user-managed Pi always read as unverified and was never offered.
    authMarkers: ['.pi/agent/auth.json'],
    capabilities: ['native', 'models', 'resume'],
    // Through `pi-acp` Pi reports its context usage, and the ACP driver waits for it to exit when a
    // run is stopped. In a terminal it has neither.
    laneCapabilities: ['usage', 'cancel_confirmed'],
    sessionOperations: [...NATIVE_SESSION_OPERATIONS],
    entitlementHints: ['user_managed'],
    limitations: ['history_is_native_not_adea'],
    requiredCapabilities: ['native'],
    // Pi has no ACP mode of its own; `pi-acp` serves it over `pi --mode rpc`, so a Pi turn streams
    // its replies, tools and context usage like any ACP harness. Without it Pi runs in a terminal.
    acpAdapter: {
      executableNames: ['pi-acp'],
      envOverride: 'ADEA_HARNESS_PI_ACP_EXECUTABLE',
      homeRelativePaths: [
        '.local/bin',
        '.npm-global/bin',
        '.pi/pi-acp/node_modules/.bin',
        '.pi/pi-acp/bin',
      ],
      absolutePaths: ['/opt/homebrew/bin', '/usr/local/bin'],
      scripts: ['.pi/pi-acp/dist/index.js', '.pi/pi-acp/node_modules/pi-acp/dist/index.js'],
      harnessCommandEnv: 'PI_ACP_PI_COMMAND',
    },
    // `pi update` updates an install by the official installer; an npm install updates with npm.
    npmPackage: '@earendil-works/pi-coding-agent',
    selfUpdateArgv: ['update'],
    // Offline: list what is configured, never refresh from the network.
    modelSource: {
      kind: 'cli',
      argv: ['--list-models'],
      env: { PI_OFFLINE: '1' },
      format: 'pi-table',
    },
  },
]

/** What a family declares, with its lane capabilities only when its lane is available. */
export function declaredCapabilities(
  spec: Pick<HarnessFamilySpec, 'capabilities' | 'laneCapabilities'>,
  acpAvailability: 'available' | 'adapter_required' | 'unavailable'
): readonly string[] {
  return acpAvailability === 'available'
    ? [...spec.capabilities, ...(spec.laneCapabilities ?? [])]
    : spec.capabilities
}

/**
 * A harness that speaks the Agent Client Protocol itself: found like any other (PATH, the login
 * shell's PATH, the usual install folders) and driven over stdio by `executable ...acpArgv`. Each
 * `acpArgv` is the subcommand or flag that harness's own `--help` names for its ACP server.
 */
function acpHarness(options: {
  family: HarnessFamilyId
  displayName: string
  executableNames: readonly string[]
  acpArgv: readonly string[]
  homeRelativePaths?: readonly string[]
  absolutePaths?: readonly string[]
  appBundlePaths?: readonly string[]
  npmPackage?: string
  selfUpdateArgv?: readonly string[]
  vendorLatest?: 'cursor'
  childEnv?: Readonly<Record<string, string>>
}): HarnessFamilySpec {
  return {
    family: options.family,
    displayName: options.displayName,
    executableNames: options.executableNames,
    protocol: 'acp',
    envOverride: `ADEA_HARNESS_${options.family.toUpperCase().replaceAll('-', '_')}_EXECUTABLE`,
    homeRelativePaths: options.homeRelativePaths ?? ['.local/bin'],
    absolutePaths: [...(options.absolutePaths ?? []), '/opt/homebrew/bin', '/usr/local/bin'],
    ...(options.appBundlePaths ? { appBundlePaths: options.appBundlePaths } : {}),
    versionArgv: ['--version'],
    authMarkers: [],
    selfManagedAuth: true,
    capabilities: ['acp'],
    sessionOperations: ['session.new'],
    entitlementHints: ['user_managed', 'native_auth'],
    limitations: ['history_is_native_not_adea'],
    requiredCapabilities: ['acp'],
    acpServer: true,
    acpArgv: options.acpArgv,
    // None of these has a listing command Adea knows; each names its models when a session opens.
    modelSource: {
      kind: 'acp',
      argv: options.acpArgv,
      ...(options.childEnv ? { env: options.childEnv } : {}),
    },
    ...(options.npmPackage ? { npmPackage: options.npmPackage } : {}),
    ...(options.selfUpdateArgv ? { selfUpdateArgv: options.selfUpdateArgv } : {}),
    ...(options.vendorLatest ? { vendorLatest: options.vendorLatest } : {}),
    ...(options.childEnv ? { childEnv: options.childEnv } : {}),
  }
}

/** Controls Adea offers on neither route of a harness (terminal, ACP), named where it is listed. */
const UNSUPPORTED_CONTROLS = [
  'steer_unsupported',
  'timed_wake_unsupported',
  'locked_read_only_unsupported',
] as const

/**
 * Harnesses with their own ACP server, after the four above. Cursor, Kiro, Devin and Hermes name
 * `acp` in their `--help`; Kilo is an OpenCode fork with the same `acp` command; Gemini CLI, Qwen
 * Code, Goose, Copilot CLI and Auggie are the ACP agents listed by the protocol's own registry.
 */
const acpHarnessSpecs: readonly HarnessFamilySpec[] = [
  // Antigravity speaks ACP natively (`agy acp`) and manages its own Google sign-in; Adea never
  // reads its tokens or proxies its endpoints.
  antigravityHarness(),
  acpHarness({
    family: 'cursor',
    displayName: 'Cursor',
    executableNames: ['cursor-agent'],
    acpArgv: ['acp'],
    selfUpdateArgv: ['update'],
    vendorLatest: 'cursor',
  }),
  acpHarness({
    family: 'kiro',
    displayName: 'Kiro',
    executableNames: ['kiro-cli'],
    acpArgv: ['acp'],
    appBundlePaths: ['Kiro CLI.app/Contents/MacOS'],
    selfUpdateArgv: ['update'],
  }),
  acpHarness({
    family: 'devin',
    displayName: 'Devin',
    executableNames: ['devin'],
    acpArgv: ['acp'],
  }),
  acpHarness({
    family: 'hermes',
    displayName: 'Hermes',
    executableNames: ['hermes'],
    acpArgv: ['acp'],
    homeRelativePaths: ['.local/bin', '.hermes/hermes-agent/venv/bin'],
    selfUpdateArgv: ['update'],
  }),
  acpHarness({
    family: 'kilo',
    displayName: 'Kilo',
    executableNames: ['kilo', 'kilocode'],
    acpArgv: ['acp'],
    npmPackage: '@kilocode/cli',
  }),
  geminiHarness(),
  acpHarness({
    family: 'qwen',
    displayName: 'Qwen Code',
    executableNames: ['qwen'],
    acpArgv: ['--experimental-acp'],
    npmPackage: '@qwen-code/qwen-code',
  }),
  acpHarness({
    family: 'goose',
    displayName: 'Goose',
    executableNames: ['goose'],
    acpArgv: ['acp'],
    selfUpdateArgv: ['update'],
    // Goose sends a `session_started` event to us.i.posthog.com for every session it creates,
    // including the one the model probe opens with no one asking, when its telemetry was turned on
    // (#319). GOOSE_TELEMETRY_OFF=1 is its documented opt-out and wins over its own config.
    childEnv: { GOOSE_TELEMETRY_OFF: '1' },
  }),
  acpHarness({
    family: 'copilot',
    displayName: 'Copilot CLI',
    executableNames: ['copilot'],
    acpArgv: ['--acp'],
    npmPackage: '@github/copilot',
  }),
  acpHarness({
    family: 'auggie',
    displayName: 'Auggie',
    executableNames: ['auggie'],
    acpArgv: ['--acp'],
    npmPackage: '@augmentcode/auggie',
  }),
]

/**
 * Gemini CLI (adea#450), driven over its own ACP server. Checked against @google/gemini-cli 0.74.1:
 * - `--acp` starts the server (`--experimental-acp` is its deprecated spelling); 0.36.0 is the first
 *   release with `--acp`, so older ones are reported as unsupported rather than started.
 * - `initialize` answers `loadSession: true`, so an earlier conversation reopens with `session/load`.
 * - A turn streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` and
 *   `usage_update`, asks `session/request_permission` before a tool in its default approval mode,
 *   and the prompt's answer carries the stop reason. Its usage figures are mapped (`usage`), and the
 *   ACP driver waits for it to exit when a run is stopped (`cancel_confirmed`).
 * - It signs in by its own Google flow (`<GEMINI_CLI_HOME or HOME>/.gemini/oauth_creds.json`, or
 *   the `gemini-cli-oauth` Keychain item when the person forced encrypted storage), a stored API
 *   key (`gemini-cli-api-key`), or a key or Vertex AI setting in the environment or in
 *   `.gemini/.env`. With none of them it is signed out and is not offered: a launch would only stop
 *   at its sign-in.
 * Not claimed on any route: steering a running turn (a second `session/prompt` aborts the running
 * one), a timed wake, or a locked read-only mode (its `plan` approval mode is a rule, not an
 * enforced boundary). Its headless `--output-format stream-json` mode was evaluated and is not used:
 * it has no permission request, so a tool would run only if approved up front.
 */
function geminiHarness(): HarnessFamilySpec {
  const base = acpHarness({
    family: 'gemini',
    displayName: 'Gemini CLI',
    executableNames: ['gemini'],
    acpArgv: ['--acp'],
    npmPackage: '@google/gemini-cli',
  })
  const { selfManagedAuth: _selfManaged, ...rest } = base
  return {
    ...rest,
    capabilities: [...base.capabilities, 'resume'],
    laneCapabilities: ['usage', 'cancel_confirmed'],
    sessionOperations: ['session.new', 'session.resume'],
    limitations: [...base.limitations, ...UNSUPPORTED_CONTROLS],
    minimumVersion: '0.36.0',
    authAnyOf: {
      homeEnv: 'GEMINI_CLI_HOME',
      files: ['.gemini/oauth_creds.json', '.gemini/.env'],
      env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'],
    },
    authKeychainServices: ['gemini-cli-oauth', 'gemini-cli-api-key'],
  }
}

/**
 * Antigravity CLI (`agy`, adea#450), from Google's documentation of 1.6:
 * - `agy acp` is its ACP server, with `session/load`, `session/resume` and `session/close`; it
 *   signs in and keeps its conversations as the CLI does.
 * - A terminal reopens a conversation with `--conversation <id>`; the id comes from agy's own
 *   status report (antigravity-conversation.ts).
 * Adea offers none of these on either route: steering a running turn (`agy acp` takes a second
 * prompt as a steer, and Adea sends none), a timed wake, or a locked read-only mode.
 */
function antigravityHarness(): HarnessFamilySpec {
  const base = acpHarness({
    family: 'antigravity',
    displayName: 'Antigravity',
    executableNames: ['agy'],
    acpArgv: ['acp'],
    selfUpdateArgv: ['update'],
  })
  return {
    ...base,
    capabilities: [...base.capabilities, 'resume'],
    sessionOperations: ['session.new', 'session.resume'],
    limitations: [...base.limitations, ...UNSUPPORTED_CONTROLS],
  }
}

export const harnessFamilySpecs: readonly HarnessFamilySpec[] = [
  ...nativeHarnessSpecs,
  ...acpHarnessSpecs,
]

export function harnessFamilySpec(family: string): HarnessFamilySpec | undefined {
  return harnessFamilySpecs.find((spec) => spec.family === family)
}
