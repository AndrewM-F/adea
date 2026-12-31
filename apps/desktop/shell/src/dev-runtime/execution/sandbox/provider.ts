// Sandbox execution provider (adea#329): each Sandbox session runs in its own Docker Sandboxes
// microVM, driven through the `sbx` CLI on the project's host. What the device runs proved
// (docs/329 feasibility gate, sbx 0.55.0) shapes every step:
//
// - One sandbox per session, created detached (`sbx run -d`) so it outlives every client. Each pane
//   is `sbx exec -it` of the guest's own login shell on a host PTY, which the terminal host keeps
//   like any other terminal. The shell runs ADEA's shell wrapper (shell-integration.ts) when the
//   guest's shell is bash, so the pane is the normal ADEA terminal view: blocks, command input,
//   folder and branch. Panes used to run under guest tmux, which drew its own screen on the
//   alternate buffer: no scrollback, no blocks, and the wrapper's events never got through.
// - The code gets in one of four ways (`SandboxSource`, Settings › Machines › Execution):
//   - Clone (default), from the project's main checkout: `sbx` refuses linked worktrees and bare
//     repositories as clone sources, and mounts the source read-only. The session's ref is chosen
//     after create, in the guest, by fetching it from `/run/sandbox/source`.
//   - Folder: the main checkout itself, mounted read-write at its own path. Nothing is switched:
//     the sandbox works on what the folder has checked out, and its edits are the folder's.
//   - Worktree: a clone, as above, on the branch of a new host worktree made for the session
//     (`git worktree add -b <branch>` in ADEA's worktree folder). The guest mounts neither the
//     worktree nor the repository's git folder: its commits are fetched and the worktree moved to
//     them (`syncWorktree`) as they appear, and when the sandbox stops. The worktree stays when the
//     session is deleted. Sandboxes made before this mount both, until they are deleted.
//   - Forge, below.
//   The guest's working directory is asked from the guest (`git rev-parse --show-toplevel`) and
//   stored per session. Folder work lives on this computer, so delete has nothing to export from
//   it.
// - Forge mode (mountless) never exposes the base checkout: the guest clones from the project's
//   forge itself. The guest has no forge credentials, and the default network policy blocks some
//   hosts (package mirrors among them); a refusal is reported as `network_blocked`, never retried
//   silently or downgraded.
// - A Docker Sandboxes restart stops every sandbox and ends every guest shell. A sandbox
//   found stopped that ADEA did not stop is reported as stopped by something else, with a
//   restart action; its panes are reported lost, never presented as surviving.
// - Stop is `sbx stop`, archive is stop and keep, delete exports the session's work first and only
//   then removes the sandbox with `sbx rm --force`: commits as `git format-patch`, uncommitted
//   tracked changes as a binary diff, untracked files (not ignored) as a tar with their list (read
//   first, and nothing touches the guest's index), and the
//   branch from the `sandbox-<name>` remote when it answers. Each part the guest's status says
//   exists must be written, or the delete is refused and the sandbox kept: a fetched branch never
//   stands in for uncommitted or untracked work (#336 Q18, an untracked guest file was lost).
//   `refs/sandboxes/*` left in the base repository are cleaned on delete. `sbx stop` drops the
//   git remote, so a delete starts a stopped sandbox to export it.
// - A locked review (adea#452, `access: 'locked_read_only'`) starts only where
//   `lockedReviewCapability` is ready, only from a clone (the source is a read-only mount), never
//   from a warm sandbox and never with the shared Claude Code folder. Before the session is used,
//   `sbx ls --json` must list every mount read-only with the source among them, and the guest's
//   lock check must find the source unwritable and no credential; otherwise the sandbox is removed
//   and the start fails. Its saves, index changes and ports are refused, and delete fetches
//   nothing into the project.
// - Published ports bind 127.0.0.1 on this host. A guest server that listens on loopback only
//   cannot be reached through them; that is reported (`loopback_only`) so the person can bind it
//   to 0.0.0.0.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

import {
  assertExecutionUnchanged,
  ExecutionError,
  sessionAccessOf,
  type SessionAccess,
  type ExecutionHostFacts,
  type ExecutionModeCapability,
  type ExecutionPrepareRequest,
  type ExecutionProvider,
  routableExecutionContext,
  SANDBOX_REMOTE_HINT,
  type SessionExecutionContext,
} from '../../../../../../../packages/types/src/execution-mode'
import type { PrerequisiteStatus } from '../../../../../../../packages/types/src/dev-runtime-prerequisites'
import { RUNTIME_SESSION_WORK_FILES_MAX } from '../../../../../../../packages/types/src/dev-runtime'
import {
  LOCKED_GUEST_PROBE,
  LOCKED_PROOF_MESSAGES,
  LOCKED_SOURCE_TARGET,
  LockedReviewError,
  lockedReviewCapability,
  lockedNetworkDenies,
  proveLockedMounts,
  proveLockedNetwork,
  readLockedGuestProbe,
  type LockedProofFailure,
  type LockedReviewCapability,
  type LockedReviewQualification,
  type RunnerNetworkRule,
  type RunnerMount,
} from '../../../../../../../packages/types/src/locked-review'
import { SANDBOX_HARNESSES } from '../../../../../../../packages/types/src/sandbox-preferences'
import type { SandboxSource } from '../../../../../../../packages/types/src/sandbox-session'
import type { SessionWorkState } from '../../../../../../../packages/types/src/session-execution-routing'
import type { DevScope } from '../../authority'
import type { WorktreeService } from '../../worktrees/service'
import { assertOwnHost, ownHostId, ProviderExecutionError, repoForBase } from '../common'
import { terminalAppearanceEnv } from '../../terminal/terminal-appearance'
import {
  EXPORT_DIFF_FLAGS,
  porcelainPaths,
  stagedAndChanged,
  unquoteGitPath,
} from '../worktree-session-environment'
import { ensureBinding, signInServices } from './credential-binding'
import { KEYRING_LOCKED_MESSAGE, SBX_KEYRING_LOCKED, type SbxResult, type SbxRun } from './sbx'
import { changeGuestGitIndex, type SandboxGitIndexRequest } from './guest-git-index'
import { saveGuestFile, type SandboxFileSave } from './guest-file-write'
import {
  guestPreviewListArgs,
  openGuestPreview,
  parseGuestPreviewListeners,
  type GuestPreviewListener,
} from './guest-preview'
import type { SandboxRecord, SandboxStore } from './store'

/** The oldest `sbx` the provider runs: the release its device runs proved. */
const SANDBOX_MINIMUM_SBX = '0.55.0'

/** Where the guest reads the main checkout in clone mode. */
const GUEST_SOURCE = '/run/sandbox/source'

/** Docker's Claude Code kit. */
const CLAUDE_KIT = /^docker\.io\/sbx\/claude-mixin(?::|@|$)/
/** Claude Code's folder for the guest user of Docker's shell kit (`agent`). */
const GUEST_CLAUDE_HOME = '/home/agent/.claude'
/**
 * The store key of the one warm sandbox on this computer: made ahead for the project of the last
 * Sandbox session, so the next session there claims a running sandbox instead of creating one
 * (`sbx create` is nearly all of a start: about 17-21 s with the Claude Code and Codex kits on
 * omarchy, every later step about 0.2 s). `creating` while it is made, so a crash leaves a
 * sandbox `reconcile` removes; `running` once made. A made one outlives the app: the next run
 * claims it, and starts it again first when the computer restarted (`warmUp`).
 */
const WARM_ID = 'adea:warm'
/**
 * sbx gives a guest a gateway through which its agent attaches any MCP server registered on this
 * computer, outside the network policy. Only the creation can close it; a person still adds one
 * to a sandbox with `sbx mcp load`.
 */
const NO_MCP_SERVERS = ['--static-mcp', 'none'] as const

/** Separates the login shell from the rest of a guest answer. */
const SHELL_MARK = 'ADEA_LOGIN_SHELL='
/** Prints the guest user's login shell after `SHELL_MARK`, in the same call as the checkout. */
const LOGIN_SHELL_LINE = `printf '${SHELL_MARK}%s\\n' "$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)"`

/**
 * Turns off Codex's update check in the guest (Andrew, Dec 11: agents in a sandbox update only
 * when the person asks). With it on, Codex opens on a blocking "Update available" box whenever
 * Docker's kit is behind the latest release, which looked like a frozen screen. The key goes
 * first in the kit's config.toml: after its tables, TOML would put it inside the last one.
 */
export const CODEX_NO_UPDATE_CHECK_LINE = [
  // Best effort: a sandbox whose config cannot be written still starts.
  '{ if command -v codex >/dev/null 2>&1; then c="$HOME/.codex/config.toml"; mkdir -p "$HOME/.codex"; touch "$c"',
  'if ! grep -q \'^check_for_update_on_startup\' "$c"; then { echo \'check_for_update_on_startup = false\'; cat "$c"; } > "$c.adea" && mv "$c.adea" "$c"; fi; fi; } || true',
].join('; ')

/**
 * Trusts the guest's working folder for Claude Code and Codex as the sandbox is made, so a harness
 * started in it opens on the session, not on its folder trust prompt (Andrew, Dec 11). The records
 * are the ones each harness writes when the person accepts its prompt (harness/folder-trust.ts):
 * Claude Code's `projects["<folder>"].hasTrustDialogAccepted` in `~/.claude.json`, through
 * whichever of node and python3 the guest has, and Codex's `[projects."<folder>"]` table with
 * `trust_level = "trusted"` at the end of `~/.codex/config.toml`. Every other key is kept, each file
 * is replaced whole, and a guest where either cannot be written still starts.
 */
const CLAUDE_TRUST_NODE = [
  'const fs=require("fs");const [f,t]=process.argv.slice(1);let c={};',
  'try{c=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){if(e.code!=="ENOENT")process.exit(0)}',
  'if(!c||typeof c!=="object"||Array.isArray(c))process.exit(0);',
  'const p=c.projects&&typeof c.projects==="object"&&!Array.isArray(c.projects)?c.projects:{};',
  'const r=p[t]&&typeof p[t]==="object"?p[t]:{};if(r.hasTrustDialogAccepted===true)process.exit(0);',
  'c.projects={...p,[t]:{...r,hasTrustDialogAccepted:true}};',
  'fs.writeFileSync(f+".adea",JSON.stringify(c,null,2)+"\\n",{mode:0o600});fs.renameSync(f+".adea",f)',
].join('')
const CLAUDE_TRUST_PYTHON = [
  'import json,os,sys',
  'f,t=sys.argv[1:3]',
  'try:',
  ' c=json.load(open(f)) if os.path.exists(f) else {}',
  'except Exception:',
  ' sys.exit(0)',
  'p=c.get("projects") if isinstance(c,dict) else None',
  'p=p if isinstance(p,dict) else {}',
  'r=p.get(t) if isinstance(p.get(t),dict) else {}',
  'if not isinstance(c,dict) or r.get("hasTrustDialogAccepted") is True: sys.exit(0)',
  'p[t]=dict(r,hasTrustDialogAccepted=True)',
  'c["projects"]=p',
  'w=open(f+".adea","w")',
  'json.dump(c,w,indent=2)',
  'w.write("\\n")',
  'w.close()',
  'os.replace(f+".adea",f)',
].join('\n')
export const GUEST_TRUST_LINES = [
  // Best effort, like the update check above: a folder that cannot be trusted is asked about.
  '{ t="$(git rev-parse --show-toplevel)"; if command -v claude >/dev/null 2>&1; then f="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"',
  `if command -v node >/dev/null 2>&1; then node -e '${CLAUDE_TRUST_NODE}' "$f" "$t"`,
  `elif command -v python3 >/dev/null 2>&1; then python3 -c '${CLAUDE_TRUST_PYTHON}' "$f" "$t"; fi; fi; } || true`,
  '{ t="$(git rev-parse --show-toplevel)"; if command -v codex >/dev/null 2>&1; then case "$t" in *\\"*|*\\\\*) ;; *) c="$HOME/.codex/config.toml"; mkdir -p "$HOME/.codex"; touch "$c"',
  'if ! grep -qxF "[projects.\\"$t\\"]" "$c"; then { cat "$c"; printf \'\\n[projects."%s"]\\ntrust_level = "trusted"\\n\' "$t"; } > "$c.adea" && mv "$c.adea" "$c"; fi;; esac; fi; } || true',
].join('\n')

// ─── Capability ──────────────────────────────────────────────────────────────

/** The Docker Sandboxes prerequisite as the machine's #330 service reports it. */
export type DockerSandboxesStatus = Pick<
  PrerequisiteStatus,
  'state' | 'reason' | 'message' | 'version'
> &
  Readonly<{ job?: PrerequisiteStatus['job'] }>

/**
 * Why Sandbox can or cannot start on this machine:
 * `not_installed`, `outdated` (older than 0.55.0), `signed_out` (`sbx login` needed),
 * `virtualization_unavailable` (no KVM access on Linux, Windows Hypervisor Platform off),
 * `unsupported` (a Mac without Apple silicon or older than macOS 14, Windows 10, other OSes),
 * `installing`, `check_failed` (sbx did not answer). Only `ready` starts a session.
 */
export type SandboxCapabilityState =
  | 'ready'
  | 'not_installed'
  | 'outdated'
  | 'signed_out'
  | 'virtualization_unavailable'
  | 'unsupported'
  | 'installing'
  | 'check_failed'

export function sandboxCapabilityState(
  status: DockerSandboxesStatus | undefined
): Readonly<{ state: SandboxCapabilityState; hint: string }> {
  if (!status) return { state: 'check_failed', hint: 'Docker Sandboxes could not be checked.' }
  if (status.job?.state === 'running')
    return { state: 'installing', hint: 'Docker Sandboxes is installing.' }
  if (status.state === 'ready') return { state: 'ready', hint: '' }
  if (status.reason === 'outdated')
    return {
      state: 'outdated',
      hint: `Update Docker Sandboxes to ${SANDBOX_MINIMUM_SBX} or later.`,
    }
  if (status.state === 'missing')
    return { state: 'not_installed', hint: 'Install Docker Sandboxes.' }
  if (status.reason === 'sign_in')
    return { state: 'signed_out', hint: 'Sign in to Docker with sbx login.' }
  if (
    status.reason === 'virtualization' ||
    status.reason === 'permission' ||
    status.reason === 'elevation'
  )
    return {
      state: 'virtualization_unavailable',
      hint: status.message ?? 'Turn on hardware virtualization for Docker Sandboxes.',
    }
  if (status.state === 'unsupported')
    return {
      state: 'unsupported',
      hint: status.message ?? 'Docker Sandboxes cannot run on this machine.',
    }
  return {
    state: 'check_failed',
    hint: status.message ?? 'Docker Sandboxes did not answer.',
  }
}

/** The capability the contract shows. Everything but `ready` fails closed. */
export function sandboxCapability(
  status: DockerSandboxesStatus | undefined
): ExecutionModeCapability {
  const { state, hint } = sandboxCapabilityState(status)
  if (state === 'ready') return { mode: 'sandbox', state: 'ready' }
  if (state === 'unsupported')
    return { mode: 'sandbox', state: 'unsupported', reason: 'platform', hint }
  return { mode: 'sandbox', state: 'needs_setup', prerequisites: ['docker-sandboxes'], hint }
}

// ─── sbx output ──────────────────────────────────────────────────────────────

export type SbxListEntry = Readonly<{
  name: string
  state: 'running' | 'stopped' | 'other'
  /** The mounts sbx reports, when it reports them (`source`, `target`, `read_only`). */
  mounts?: readonly RunnerMount[]
}>

/**
 * One mount as sbx 0.56 lists it: `<source>:<target>`, with `:ro` when it is read-only. The guest
 * path starts at the last `:/`, so a Windows drive letter stays in the source.
 */
function parseSbxMountText(text: string): RunnerMount | undefined {
  const match = /^(.+):(\/[^:]*)(?::([a-z,]+))?$/.exec(text)
  if (!match) return undefined
  return {
    source: match[1]!,
    target: match[2]!,
    readOnly: match[3]?.split(',').includes('ro') === true,
  }
}

/** sbx's mount list, or undefined when any entry is not one it can be read as. */
function parseSbxMounts(value: unknown): readonly RunnerMount[] | undefined {
  if (!Array.isArray(value)) return undefined
  const mounts: RunnerMount[] = []
  for (const item of value as unknown[]) {
    if (typeof item === 'string') {
      const mount = parseSbxMountText(item)
      if (!mount) return undefined
      mounts.push(mount)
      continue
    }
    if (typeof item !== 'object' || item === null) return undefined
    const mount = item as Record<string, unknown>
    const source = mount.source ?? mount.Source
    const target = mount.target ?? mount.Target ?? mount.destination ?? mount.Destination
    const readOnly = mount.read_only ?? mount.readOnly ?? mount.ReadOnly
    if (typeof source !== 'string' || typeof target !== 'string') return undefined
    mounts.push({ source, target, readOnly: readOnly === true })
  }
  return mounts
}

/**
 * The network rules of `sbx policy ls --json` (sbx 0.56: `{ rules: [...] }`, several hosts to a
 * rule), one per host, or undefined when any of it cannot be read. A scope that is not one
 * sandbox's reaches every sandbox, and a rule that is not active still counts as an allow but
 * never as a deny: what is unclear only ever narrows the lock.
 */
export function parseSbxNetworkPolicy(stdout: string): readonly RunnerNetworkRule[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  const items = (parsed as { rules?: unknown } | null)?.rules
  if (!Array.isArray(items)) return undefined
  const rules: RunnerNetworkRule[] = []
  for (const item of items as unknown[]) {
    if (typeof item !== 'object' || item === null) return undefined
    const rule = item as Record<string, unknown>
    if (typeof rule.resource_type !== 'string') return undefined
    if (rule.resource_type !== 'network') continue
    const { decision, resources, scope } = rule
    if (decision !== 'allow' && decision !== 'deny') return undefined
    if (!Array.isArray(resources) || typeof scope !== 'string') return undefined
    if (decision === 'deny' && rule.status !== 'active') continue
    const sandbox = scope.startsWith('sandbox:') ? scope.slice('sandbox:'.length) : undefined
    for (const resource of resources as unknown[]) {
      if (typeof resource !== 'string' || resource === '') return undefined
      rules.push({ decision, resource, ...(sandbox ? { sandbox } : {}) })
    }
  }
  return rules
}

/** `sbx ls --json`: an array of sandboxes, or an object holding one. */
export function parseSbxList(stdout: string): readonly SbxListEntry[] {
  return readSbxList(stdout) ?? []
}

/** The raw entries of `sbx ls --json`, undefined for an answer that is not a list. */
function readSbxListItems(stdout: string): readonly unknown[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim() || '[]')
  } catch {
    return undefined
  }
  // An empty list may be written `null`, alone or under its key; any other shape is no list.
  const listing =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? Object.entries(parsed).find(([key]) =>
          ['sandboxes', 'items', 'Sandboxes'].includes(key)
        )?.[1]
      : parsed
  const items = listing === null ? [] : listing
  return Array.isArray(items) ? (items as unknown[]) : undefined
}

/** One listed sandbox's fields, including its mounts. */
function parseSbxEntry(record: Record<string, unknown>, name: string): SbxListEntry {
  const status = record.status ?? record.state ?? record.Status ?? record.State
  const text = typeof status === 'string' ? status.toLowerCase() : ''
  const mounts = parseSbxMounts(record.mounts ?? record.Mounts)
  return {
    name,
    ...(mounts ? { mounts } : {}),
    state: /running|^up\b/.test(text)
      ? 'running'
      : /stopped|exited|created|^down\b/.test(text)
        ? 'stopped'
        : 'other',
  }
}

/**
 * The same, undefined for an answer that cannot be read: that proves no sandbox gone, and one
 * read as missing is deleted without saving its work.
 */
function readSbxList(stdout: string): readonly SbxListEntry[] | undefined {
  const items = readSbxListItems(stdout)
  if (!items) return undefined
  const entries: SbxListEntry[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const name = record.name ?? record.Name
    if (typeof name !== 'string') continue
    entries.push(parseSbxEntry(record, name))
  }
  return entries
}

/** One named sandbox from `sbx ls --json`, without parsing every other entry's mounts. */
function findSbxEntry(stdout: string, name: string): SbxListEntry | 'missing' | 'unknown' {
  const items = readSbxListItems(stdout)
  if (!items) return 'unknown'
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const entryName = record.name ?? record.Name
    if (entryName !== name) continue
    return parseSbxEntry(record, name)
  }
  return 'missing'
}

/** The names `sbx ls --json` lists, for reconcile, without reading states or mounts. */
function readSbxListNames(stdout: string): ReadonlySet<string> | undefined {
  const items = readSbxListItems(stdout)
  if (!items) return undefined
  const names = new Set<string>()
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const name = record.name ?? record.Name
    if (typeof name === 'string') names.add(name)
  }
  return names
}

/** Why an `sbx` step failed, as a provider code the UI can label. */
export type SandboxFailure =
  | 'network_blocked'
  | 'packages_blocked'
  | 'signed_out'
  | 'keyring_locked'
  | 'not_main_checkout'
  | 'forge_refused'
  | 'sbx_failed'

export function classifySbxFailure(output: string): SandboxFailure {
  if (SBX_KEYRING_LOCKED.test(output)) return 'keyring_locked'
  if (/not (?:logged|signed) in|sbx login|unauthori[sz]ed|unauthenticated/i.test(output))
    return 'signed_out'
  if (/worktree|bare repo/i.test(output)) return 'not_main_checkout'
  if (
    /\b403\b|forbidden|blocked by (?:the )?(?:network )?policy|denied by policy|policy denied/i.test(
      output
    )
  )
    return 'network_blocked'
  if (
    /authentication failed|could not read username|repository not found|terminal prompts disabled/i.test(
      output
    )
  )
    return 'forge_refused'
  return 'sbx_failed'
}

const FAILURE_MESSAGES: Readonly<Record<SandboxFailure, string>> = {
  network_blocked:
    'The sandbox network policy blocked a host it needs. Allow it with sbx policy allow network.',
  packages_blocked: 'The sandbox network policy blocked a package download the sandbox needs.',
  signed_out: 'Sign in to Docker with sbx login.',
  keyring_locked: KEYRING_LOCKED_MESSAGE,
  not_main_checkout: "Sandboxes start from the project's main checkout.",
  forge_refused: 'The forge refused the clone. The sandbox has no forge credentials.',
  sbx_failed: 'Docker Sandboxes could not prepare the sandbox.',
}

function failure(code: SandboxFailure, detail?: string): ProviderExecutionError {
  const tail = detail?.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ')
  return new ProviderExecutionError(
    code === 'signed_out' || code === 'keyring_locked'
      ? 'prerequisite_missing'
      : code === 'not_main_checkout'
        ? 'unsupported_mode'
        : 'provider_failed',
    tail && code === 'sbx_failed' ? `${FAILURE_MESSAGES[code]} ${tail}` : FAILURE_MESSAGES[code],
    code,
    [],
    code === 'network_blocked' || code === 'sbx_failed'
  )
}

function outputOf(result: SbxResult): string {
  return `${result.stdout}\n${result.stderr}`
}

/** The last non-empty line, trimmed. */
function lastLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? ''
  )
}

/** Which addresses a guest port listens on, from `ss -ltn` or `netstat -ltn`. */
export function guestBinding(listing: string, port: number): GuestBinding {
  const addresses: string[] = []
  for (const line of listing.split(/\r?\n/)) {
    for (const field of line.trim().split(/\s+/)) {
      const match = /^(.*)[:.](\d+)$/.exec(field)
      if (match && Number(match[2]) === port) {
        addresses.push(match[1]!)
        break
      }
    }
  }
  if (addresses.length === 0) return 'not_listening'
  const wildcard = addresses.some((address) => ['0.0.0.0', '*', '[::]', '::', ''].includes(address))
  return wildcard ? 'all' : 'loopback_only'
}

// ─── Names and refs ──────────────────────────────────────────────────────────

/** The sandbox a session owns: stable, so a retry or a recovery finds the same one. */
export function sandboxName(sessionId: string): string {
  return `adea-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`
}

/** A ref or branch that is safe to pass to git as one argument. */
function safeRef(value: string, what: string): string {
  if (
    !/^[A-Za-z0-9._/@^~{}-]+$/.test(value) ||
    value.startsWith('-') ||
    value.includes('..') ||
    value.endsWith('/') ||
    value.endsWith('.lock')
  )
    throw new ExecutionError('context_unavailable', `${what} is not a valid git name`)
  return value
}

/** An agent kit reference: a registry image (`docker.io/sbx/claude-mixin:latest`), never a flag. */
function safeKit(value: string): string {
  if (
    !/^[a-z0-9][a-z0-9._/-]{0,200}(?::[A-Za-z0-9._-]{1,128})?(?:@sha256:[0-9a-f]{64})?$/.test(value)
  )
    throw new ExecutionError('context_unavailable', 'an agent kit is a registry reference')
  return value
}

/** A kit reference without its tag or digest (`docker.io/sbx/claude-mixin`). */
function kitRepository(kit: string): string {
  return kit.replace(/@sha256:[0-9a-f]{64}$/, '').replace(/:[A-Za-z0-9._-]{1,128}$/, '')
}

/** Harnesses ADEA installs in the guest itself when one first runs there (harness-in-shell.ts). */
const GUEST_INSTALLED_HARNESSES: ReadonlySet<string> = new Set(['pi'])

/**
 * Whether a sandbox made with `kits` has the harness of `family`: Docker's kit for it is among
 * them (Settings › Machines › Execution › Sandbox agents), or ADEA fetches it into the guest.
 */
export function sandboxHasHarness(kits: readonly string[], family: string | undefined): boolean {
  if (family === undefined) return false
  if (GUEST_INSTALLED_HARNESSES.has(family)) return true
  const harness = SANDBOX_HARNESSES.find((entry) => entry.id === family)
  if (!harness) return false
  const wanted = kitRepository(harness.kit)
  return kits.some((kit) => kitRepository(kit) === wanted)
}

/** A pane's name, as the record keeps it. */
function safePane(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw new ExecutionError('context_unavailable', 'a pane id is letters, digits, - and _')
  return value
}

/** An https URL the guest can clone without host credentials. */
export function forgeCloneUrl(remote: string): string | undefined {
  const trimmed = remote.trim()
  // `user@host:path`; an address with a scheme has its port there, not a path.
  const scp = trimmed.includes('://') ? null : /^[^@\s]+@([^@\s:]+):(.+)$/.exec(trimmed)
  // The project's own forge, whatever it is: no fixed origin is named here.
  const https = (host: string, path: string) => `https:${'//'}${host}/${path.replace(/^\//, '')}`
  if (scp) return https(scp[1]!, scp[2]!)
  try {
    const url = new URL(trimmed)
    if (url.protocol === 'ssh:') return https(url.hostname, url.pathname)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return undefined
  }
}

// ─── Provider ────────────────────────────────────────────────────────────────

/** A host git command in the base checkout (handoff, ref cleanup). */
export type HostGit = (
  args: readonly string[],
  cwd: string
) => Promise<Readonly<{ exitCode: number; stdout: string; stderr: string }>>

type SandboxPrepareRequest = ExecutionPrepareRequest &
  Readonly<{
    /** The ref the session starts from; the project's default base ref when absent. */
    ref?: string
    /** How the code gets in (`SandboxSource`); `clone` when absent. */
    source?: SandboxSource
    /** Docker agent kits the sandbox is made with (`sbx create --kit`), in order. */
    kits?: readonly string[]
    /** `locked_read_only` launches a locked review (adea#452); absent is `write`. */
    access?: SessionAccess
  }>

export type GuestBinding = 'all' | 'loopback_only' | 'not_listening' | 'unknown'

const GUEST_PORT_LISTING = 'ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null'
const GUEST_PORT_LIMIT = 256

/** Read only the local endpoint column of TCP listener rows in the guest. */
export function guestListeningPorts(listing: string): readonly number[] {
  const found = new Set<number>()
  for (const line of listing.split(/\r?\n/)) {
    const [state, , , endpoint, , tcpState] = line.trim().split(/\s+/)
    if (
      !endpoint ||
      (state !== 'LISTEN' && !(/^tcp[46]?$/.test(state ?? '') && tcpState === 'LISTEN'))
    )
      continue
    const boundary = endpoint.lastIndexOf(':')
    if (boundary < 1) continue
    const address = endpoint.slice(0, boundary)
    if (!['127.0.0.1', '0.0.0.0', '[::1]', '[::]', '::1', '::', '*'].includes(address)) continue
    const digits = endpoint.slice(boundary + 1)
    if (!/^\d{1,5}$/.test(digits)) continue
    const port = Number(digits)
    if (port > 0 && port <= 65_535) found.add(port)
    if (found.size > GUEST_PORT_LIMIT)
      throw new ExecutionError('context_unavailable', 'The sandbox has too many listening ports.')
  }
  return [...found].toSorted((left, right) => left - right)
}

type SandboxPort = Readonly<{
  hostPort: number
  guestPort: number
  /** Loopback on this host only. */
  url: string
  /** Whether the guest server can be reached: it must listen on 0.0.0.0 or [::]. */
  guestBinding: GuestBinding
}>

/** What the session's sandbox is doing now, beyond what the context says. */
type SandboxSessionStatus = Readonly<{
  state: 'running' | 'stopped' | 'missing' | 'unknown'
  /** Who stopped it: `outside` is a Docker Sandboxes restart or an `sbx stop` ADEA did not run. */
  stoppedBy?: 'adea' | 'outside'
  /** Panes whose guest shell is gone (the sandbox stopped or went away under them). */
  lostPanes: readonly string[]
  /** `restart`: start the same sandbox again (its files are kept). */
  action?: 'restart'
}>

type SandboxHandoff = Readonly<{
  /** Commits after the session's start, as `git format-patch` output. */
  commitsPath?: string
  /** Uncommitted changes to tracked files, as a binary diff (untracked files are in the tar). */
  changesPath?: string
  /** Untracked files (not ignored), byte for byte, as a tar; their paths in `untracked.txt`. */
  untrackedPath?: string
  /** Where the branch was fetched in the base repository, when the sandbox remote answered. */
  ref?: string
}>

/**
 * ADEA's shell wrapper for a pane's guest bash (shell-integration.ts): the files it runs, their
 * version, and the pane's key. The host checks every event the guest shell sends against the key.
 */
export type GuestShellWrapper = Readonly<{
  version: string
  /** The wrapper's bash init file. */
  init: string
  /** Its pull request lookup helper. */
  prLookup: string
  /** The pane's key (`ShellIntegration.keyFor(terminalId)`). */
  key: string
  promptMode: 'adea' | 'shell'
}>

type SandboxPaneLaunch = Readonly<{
  /** `sbx` arguments for a host PTY; run them with `sbxChildEnv`. */
  args: readonly string[]
  pane: string
  /** Whether the pane's shell runs ADEA's wrapper. */
  wrapped: boolean
  /** The guest's login shell the pane runs, when the guest named it. */
  shell?: string
}>

export type SandboxExecutionProviderInput = Readonly<{
  scope: DevScope
  worktrees: Pick<WorktreeService, 'listRepos' | 'ensurePrimaryWorktree'>
  sbx: SbxRun
  /** The Docker Sandboxes prerequisite as this machine's #330 service reports it. */
  docker: (options?: Readonly<{ refresh?: boolean }>) => Promise<DockerSandboxesStatus | undefined>
  store: SandboxStore
  /** Where delete writes each sandbox's exported work. */
  handoffDir: string
  /** The folder a `worktree` session's host worktree is made in, for a main checkout. */
  worktreeBaseDir?: (repoCanonicalRoot: string) => string
  git: HostGit
  defaultBaseRef?: (projectId: string) => string | undefined
  /** A free loopback port on this host. */
  freePort?: () => Promise<number>
  now?: () => Date
  /** Waits between reads of a restarted sandbox's remote; a timer when absent. */
  sleep?: (ms: number) => Promise<void>
  /** Keeps one warm sandbox ready for the next Sandbox session (`WARM_ID`); on unless false. */
  warm?: boolean
  /**
   * Where this computer keeps one Claude Code folder per project (owner-only, never the person's
   * own `~/.claude`): mounted as the guest's `~/.claude` in each of its sandboxes that has the
   * Claude Code kit, so a `/login` in one signs in the project's others, and its session logs
   * (which chat follows) are on this host. Without it each sandbox keeps its own sign-in.
   */
  claudeHome?: string
  /**
   * sbx's credentials.yaml: a sandbox with Claude Code or Codex gets that agent's sign-in approval
   * added there first (credential-binding.ts), or its sign-in is refused by the sandbox's proxy.
   * Unset, the file is not touched.
   */
  credentialsFile?: string
  /**
   * What locked review (adea#452) checks this host against: the qualified hosts (the shipped
   * table when absent) and this host's platform and architecture (this process's when absent).
   */
  lockedReview?: Readonly<{
    qualifications?: readonly LockedReviewQualification[]
    platform?: string
    arch?: string
  }>
}>

export type SandboxExecutionProvider = ExecutionProvider &
  Readonly<{
    prepare(request: SandboxPrepareRequest): Promise<SessionExecutionContext>
    /** The stored context of a session's sandbox (state `unknown` until `resume`). */
    storedContext(sessionId: string): SessionExecutionContext | undefined
    /** The branch the session's sandbox works on in its guest, while ADEA keeps its record. */
    storedBranch(sessionId: string): string | undefined
    /**
     * Where a harness in the session's sandbox keeps its session, seen from this host: the guest
     * folder it runs in, and the shared Claude Code folder when the sandbox mounts it. Undefined
     * until the guest named its folder.
     */
    harnessView(sessionId: string): Readonly<{ guestPath: string; claudeHome?: string }> | undefined
    /**
     * Whether the session's sandbox has the harness of `family`: its Docker kit was among the
     * sandbox's kits, or it is one ADEA fetches into the guest (Pi). Undefined for a sandbox made
     * before its kits were recorded.
     */
    hasHarness(sessionId: string, family: string | undefined): boolean | undefined
    status(context: SessionExecutionContext): Promise<SandboxSessionStatus>
    /** Starts a stopped sandbox again; its panes start fresh. */
    restart(
      context: SessionExecutionContext,
      expectedGeneration?: number
    ): Promise<SessionExecutionContext>
    /** Whether the session's sandbox is recorded as archived; undefined without one. */
    storedArchived(sessionId: string): boolean | undefined
    /**
     * Tells the provider which commit a read found the guest's checkout on, and whether it has
     * uncommitted files: a `worktree` session's host worktree follows the commit, and the project
     * keeps a copy of the files, in the background.
     */
    noteHead(sessionId: string, head: string | undefined, dirty?: boolean): void
    /** The project's ref with the session's last saved uncommitted files, when it has one. */
    savedEdits(sessionId: string): string | undefined
    /** Resolves once no create, lifecycle step, save or check of the session's sandbox runs. */
    idle(sessionId: string): Promise<void>
    /** A restored session's sandbox: no longer archived, still stopped until it is restarted. */
    unarchive(context: SessionExecutionContext): Promise<SessionExecutionContext>
    /** The `sbx exec -it … <login shell>` a pane runs, without ADEA's wrapper. */
    paneLaunch(context: SessionExecutionContext, paneId: string): SandboxPaneLaunch
    /**
     * The pane a new host terminal shows: the guest's login shell, with ADEA's wrapper installed in
     * the guest first when one is given and the guest's shell is bash.
     */
    claimPane(
      context: SessionExecutionContext,
      terminalId: string,
      liveTerminalIds: readonly string[],
      wrapper?: GuestShellWrapper
    ): Promise<SandboxPaneLaunch>
    /**
     * Writes `line` as an owner-only script in the guest that removes itself when sourced, and
     * answers its path there. The line goes over stdin, never as shell text of the write itself.
     */
    writeLaunchScript(
      context: SessionExecutionContext,
      terminalId: string,
      line: string
    ): Promise<string>
    /** Why Sandbox can or cannot start on this machine now. */
    readiness(): Promise<Readonly<{ state: SandboxCapabilityState; hint: string }>>
    /** Whether a locked review (adea#452) can start on this machine now, with its reason. */
    lockedReadiness(): Promise<LockedReviewCapability>
    /**
     * Whether Docker Sandboxes answers now (`sbx ls --json` succeeds within a few seconds): false
     * while its daemon is down or restarting.
     */
    answers(): Promise<boolean>
    /** Runs one `sh -c` script in the guest's working folder (`$1`); never starts a stopped one. */
    guestRun(
      context: SessionExecutionContext,
      script: string,
      args?: readonly string[],
      timeoutMs?: number
    ): Promise<SbxResult>
    saveGuestFile(
      context: SessionExecutionContext,
      request: SandboxFileSave
    ): ReturnType<typeof saveGuestFile>
    changeGuestIndex(
      context: SessionExecutionContext,
      request: SandboxGitIndexRequest
    ): ReturnType<typeof changeGuestGitIndex>
    listeningPorts(context: SessionExecutionContext): Promise<readonly number[]>
    previewListeners(context: SessionExecutionContext): Promise<readonly GuestPreviewListener[]>
    openPreview(
      context: SessionExecutionContext,
      listener: GuestPreviewListener,
      signal: AbortSignal
    ): ReturnType<typeof openGuestPreview>
    publishPort(context: SessionExecutionContext, guestPort: number): Promise<SandboxPort>
    unpublishPort(context: SessionExecutionContext, hostPort: number): Promise<void>
    workState(context: SessionExecutionContext): Promise<SessionWorkState | undefined>
    /**
     * The guest's unsaved work for a delete confirmation, read even while the sandbox is stopped
     * (an archived session's always is): it is started for the read and stopped again after, so
     * a cancelled delete leaves it as it was. Undefined when the guest cannot be read.
     */
    workBeforeDelete(context: SessionExecutionContext): Promise<SessionWorkState | undefined>
    handoff(context: SessionExecutionContext): Promise<SandboxHandoff>
    /**
     * Retries the removal of sandboxes a failed create left behind (records still `creating`
     * that no create is running for), checked against `sbx ls --json`. A record is dropped only
     * once its sandbox is proven gone; while Docker Sandboxes does not answer, every record stays.
     * Resolves with the names it proved gone.
     */
    reconcile(): Promise<readonly string[]>
    /**
     * Starts the warm sandbox kept for the next Sandbox session again when it is stopped, so a
     * session after a restart still starts at once. Best effort.
     */
    warmUp(): Promise<void>
    /**
     * Makes the warm sandbox for `projectId`'s main checkout ahead of its first Sandbox session,
     * when Sandbox is that project's default (Andrew, Dec 13). Replaces one made for anything else;
     * nothing when Docker Sandboxes is not ready. Best effort, never throws.
     */
    prewarmProject(
      request: Readonly<{ projectId: string; source: SandboxSource; kits: readonly string[] }>
    ): Promise<void>
    /** Removes the warm sandbox when `known` no longer has its project; no session can claim it. */
    releaseWarm(known: (projectId: string) => boolean): Promise<void>
  }>

/** How long `answers` waits for `sbx ls` before it reads Docker Sandboxes as not answering. */
const SBX_ANSWER_TIMEOUT_MS = 5_000

/** A login shell path's program name (`/bin/bash` → `bash`); undefined for anything else. */
function guestShellName(path: string): string | undefined {
  const name = path.trim().split('/').at(-1) ?? ''
  return /^[a-z][a-z0-9._-]{0,31}$/.test(name) ? name : undefined
}

/** The record as running again: whoever stopped it no longer matters. */
function running(record: SandboxRecord): SandboxRecord {
  const next: { -readonly [K in keyof SandboxRecord]: SandboxRecord[K] } = { ...record }
  next.state = 'running'
  delete next.stoppedBy
  return next
}

function defaultFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

/** Host git while it takes a sandbox's commits: no hook runs, and no submodule is followed. */
const QUIET_GIT = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'submodule.recurse=false',
  '-c',
  'fetch.recurseSubmodules=false',
] as const

/**
 * Keeps the guest's uncommitted and untracked files as one commit on the checkout's HEAD, under
 * `refs/adea/unsaved`, and prints it; prints `clean` when there are none. It works on a copy of the
 * index and touches no branch or file. Untracked files over 200 MB together are left out.
 */
const UNSAVED_SCRIPT = [
  'cd "$1" || exit 1',
  't=$(mktemp -d) || exit 1',
  'trap \'rm -rf "$t"\' EXIT',
  'size=$(git ls-files -z --others --exclude-standard | du -cb --files0-from=- 2>/dev/null | tail -n1 | cut -f1)',
  'index=$(git rev-parse --git-path index) || exit 1',
  'if [ -f "$index" ]; then cp "$index" "$t/index" || exit 1; fi',
  'export GIT_INDEX_FILE="$t/index"',
  'if [ "${size:-0}" -gt 209715200 ]; then git add -u; else git add -A; fi >&2 || exit 1',
  'tree=$(git write-tree) || exit 1',
  'head=$(git rev-parse -q --verify HEAD)',
  'if [ -n "$head" ] && [ "$tree" = "$(git rev-parse "$head^{tree}")" ]; then echo clean; exit 0; fi',
  'last=$(git rev-parse -q --verify refs/adea/unsaved)',
  'if [ -n "$last" ] && [ "$(git log -1 --format="%T %P" "$last")" = "$tree $head" ]; then echo "$last"; exit 0; fi',
  'new=$(git -c user.name=ADEA -c user.email=adea@localhost commit-tree "$tree" ${head:+-p "$head"} -m "Uncommitted changes") || exit 1',
  'git update-ref refs/adea/unsaved "$new" && echo "$new"',
].join('\n')

/** How often reads may save a session's uncommitted files again; a stop always does. */
const UNSAVED_EVERY_MS = 15_000

/** Where the project keeps a sandbox's uncommitted files (`UNSAVED_SCRIPT`). */
function unsavedRef(name: string): string {
  return `refs/adea/sandboxes/${name}/unsaved`
}

/** Where `sbx` mounts a folder of this computer in the guest: `C:\work` is `/c/work` there. */
export function guestMountPath(path: string): string {
  const drive = /^([A-Za-z]):[\\/]*(.*)$/.exec(path)
  if (!drive) return path.startsWith('\\\\') ? path.slice(1).replaceAll('\\', '/') : path
  return `/${drive[1]!.toLowerCase()}/${drive[2]!.replaceAll('\\', '/')}`.replace(/\/+$/, '')
}

/** Whether the guest works on its own clone of the project, which this computer reads back from. */
function hasOwnClone(record: SandboxRecord): boolean {
  return record.source === 'clone' || record.worktreeSync === true
}

const NO_WORK: SessionWorkState = {
  dirty: false,
  unpushed: false,
  uncommitted: 0,
  untracked: 0,
  commits: 0,
}

/** Whether the guest works in a folder of this computer: deleting the sandbox loses nothing. */
function isHostBacked(record: SandboxRecord): boolean {
  return record.source === 'folder' || (record.source === 'worktree' && !hasOwnClone(record))
}

/** A linked worktree has a `.git` file; the main checkout has a `.git` directory. */
function isMainCheckout(root: string): boolean {
  try {
    return statSync(join(root, '.git')).isDirectory()
  } catch {
    return false
  }
}

/**
 * The guest's status script: `git status` with every untracked file listed, then the commits
 * after the session's start (`1` when the start is unknown: assume there are some).
 */
/** How long Restart waits for a clone sandbox's host remote: 20 reads, half a second apart. */
const REMOTE_READY_ATTEMPTS = 20
const REMOTE_READY_INTERVAL_MS = 500

// A new branch has no commit yet (`git checkout --orphan`): HEAD names none until its first one.
const WORK_STATUS_SCRIPT =
  'cd "$1" && git status --porcelain --untracked-files=all && echo "@@" && if ! git rev-parse -q --verify HEAD >/dev/null; then echo 0; elif [ -n "$2" ]; then git rev-list --count "$2..HEAD"; else echo 1; fi'

/** How much a delete's export may carry from the guest in one answer (patches, diff, tar). */
const EXPORT_MAX_OUTPUT = 256 * 1024 * 1024
/** The most one guest read may answer: every file name of a very large checkout. */
const READ_MAX_OUTPUT = 64 * 1024 * 1024

/** HEAD's commit, or git's empty tree on a branch with none, for a diff. */
const DIFF_BASE = '"$(git rev-parse -q --verify HEAD || git hash-object -t tree /dev/null)"'

/**
 * Tracked changes (staged and unstaged) against HEAD, as a binary diff. Read only: the index is
 * never changed, so untracked files stay untracked for their own tar.
 */
const CHANGES_DIFF_SCRIPT = `cd "$1" && git diff ${EXPORT_DIFF_FLAGS.join(' ')} ${DIFF_BASE}`
/** What is staged alone, for a change staged and then undone in the file: no diff against HEAD. */
const STAGED_DIFF_SCRIPT = `cd "$1" && git diff --cached ${EXPORT_DIFF_FLAGS.join(' ')} ${DIFF_BASE}`

/**
 * What `git format-patch <start>..HEAD` leaves out: commits only the guest's other branches hold
 * and stashes (first number), and merges, whose resolutions a patch drops (second number).
 */
const OTHER_COMMITS_SCRIPT = [
  'cd "$1" || exit 1',
  'head=$(git rev-parse -q --verify HEAD)',
  'others=$(git rev-list --count --branches --not $head $2 --remotes) || exit 1',
  'stashes=$(git rev-list -g refs/stash -- 2>/dev/null | wc -l)',
  'merges=0',
  '[ -z "$head" ] || merges=$(git rev-list --count --merges HEAD --not $2 --remotes) || exit 1',
  'echo "$((others + stashes)) $merges"',
].join('\n')

/** Every guest branch and stash after the session's start, as a git bundle in base64. */
const BRANCHES_BUNDLE_SCRIPT = [
  'cd "$1" || exit 1',
  't=$(mktemp) || exit 1',
  'n=0',
  // A bundle carries refs only, and older stashes have none.
  'for s in $(git rev-list -g refs/stash -- 2>/dev/null); do',
  ' git update-ref "refs/adea/stash/$n" "$s" || exit 1; n=$((n + 1))',
  'done',
  'head=$(git rev-parse -q --verify HEAD) && head=HEAD',
  'git bundle create -q "$t" $head --branches --glob=refs/adea/stash --not $2 --remotes && base64 "$t"',
  's=$?',
  'rm -f "$t"',
  'while [ "$n" -gt 0 ]; do n=$((n - 1)); git update-ref -d "refs/adea/stash/$n"; done',
  'exit $s',
].join('\n')

/** Untracked files that are not ignored, as a tar, base64 so it survives the text pipe. */
const UNTRACKED_TAR_SCRIPT =
  'cd "$1" && t=$(mktemp) && git ls-files --others --exclude-standard -z | tar --null -T - -cf "$t" && base64 "$t"; s=$?; rm -f "$t"; exit $s'

/**
 * The submodules that hold work no remote has, each with its git folder, as a tar in base64;
 * nothing without one. The project's own diff names a submodule's commit, never its files.
 */
const SUBMODULES_TAR_SCRIPT = [
  'cd "$1" || exit 1',
  'root=$(pwd -P)',
  'l=$(mktemp) && t=$(mktemp) || exit 1',
  "git -c core.quotepath=off ls-files -s | sed -n 's/^160000 [^\t]*\t//p' | while IFS= read -r p; do",
  ' [ -e "$p/.git" ] || continue',
  ' work=$(git -C "$p" status --porcelain && git -C "$p" rev-list --all HEAD --not --remotes) || exit 1',
  ' [ -n "$work" ] || continue',
  ' dir=$(git -C "$p" rev-parse --absolute-git-dir) || exit 1',
  ' printf \'%s\\0%s\\0\' "./$p" "./${dir#"$root"/}" >> "$l"',
  'done',
  's=$?',
  'if [ "$s" = 0 ] && [ -s "$l" ]; then tar --null -T "$l" -cf "$t" && base64 "$t"; s=$?; fi',
  'rm -f "$l" "$t"',
  'exit $s',
].join('\n')

/** The bytes of a guest export read as `latin1`. */
const exportBytes = (stdout: string) => Buffer.from(stdout, 'latin1')

/** The work the status script found, or undefined for an answer it cannot read. */
type ParsedWorkStatus = SessionWorkState &
  Readonly<{
    uncommitted: number
    untracked: number
    commits: number
    untrackedPaths: string[]
  }>

export function parseWorkStatus(stdout: string): ParsedWorkStatus | undefined {
  return parseWorkStatusOutput(stdout, true)
}

/**
 * Reads the status script's answer in one pass. Callers that only count work (workState, delete
 * confirm) pass false for `collectPaths`: they drop the paths, so unquoting every untracked file is
 * wasted on a very large checkout.
 */
function parseWorkStatusOutput(
  stdout: string,
  collectPaths: boolean
): ParsedWorkStatus | undefined {
  const at = stdout.lastIndexOf('@@')
  if (at < 0) return undefined
  const commits = Number.parseInt(stdout.slice(at + 2).trim(), 10)
  if (!Number.isFinite(commits) || commits < 0) return undefined
  const untrackedPaths: string[] = []
  const firstLines: string[] = []
  let lines = 0
  let untracked = 0
  for (const line of stdout.slice(0, at).split(/\r?\n/)) {
    if (line.trim() === '') continue
    lines += 1
    if (line.startsWith('?? ')) {
      untracked += 1
      if (collectPaths) untrackedPaths.push(unquoteGitPath(line.slice(3)))
    }
    if (firstLines.length < RUNTIME_SESSION_WORK_FILES_MAX) firstLines.push(line)
  }
  const files = porcelainPaths(firstLines)
  return {
    dirty: lines > 0,
    unpushed: commits > 0,
    uncommitted: lines - untracked,
    untracked,
    commits,
    untrackedPaths,
    ...(files.length ? { files } : {}),
  }
}

export function createSandboxExecutionProvider(
  input: SandboxExecutionProviderInput
): SandboxExecutionProvider {
  const hostId = ownHostId(input.scope)
  const now = input.now ?? (() => new Date())
  const freePort = input.freePort ?? defaultFreePort
  /** Sessions with a local create or lifecycle mutation in progress. */
  const inFlight = new Set<string>()
  // Each browser resource may open its own guest connection. Short preview checks share
  // the guest, but must finish before a lifecycle operation that could stop it runs.
  const previewChecks = new Map<string, number>()
  const previewCheckLimit = 8

  // Saves, index changes and port reads only use the running guest: a lifecycle operation waits
  // or refuses while one runs, but the session's reads, previews and state do not.
  const guestSteps = new Map<string, number>()

  const busy = (sessionId: string) =>
    inFlight.has(sessionId) || previewChecks.has(sessionId) || guestSteps.has(sessionId)
  const idleWaiters = new Map<string, (() => void)[]>()
  /** Wakes who waits for the session once nothing holds it. */
  function released(sessionId: string): void {
    if (busy(sessionId)) return
    const waiting = idleWaiters.get(sessionId)
    idleWaiters.delete(sessionId)
    for (const wake of waiting ?? []) wake()
  }
  async function idle(sessionId: string): Promise<void> {
    while (busy(sessionId))
      await new Promise<void>((wake) => {
        idleWaiters.set(sessionId, [...(idleWaiters.get(sessionId) ?? []), wake])
      })
  }

  /**
   * A delete, and the read before it, after what runs now: a session closed a moment ago is on the
   * archive shelf while its sandbox still stops. One still being made is refused as ever.
   */
  async function afterCurrent<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    while (busy(sessionId) && input.store.get(sessionId)?.state !== 'creating')
      await idle(sessionId)
    return withLifecycle(sessionId, run)
  }

  async function withLifecycle<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    if (busy(sessionId))
      throw new ExecutionError(
        'context_unavailable',
        'Another sandbox operation is in progress.',
        true
      )
    inFlight.add(sessionId)
    try {
      return await run()
    } finally {
      inFlight.delete(sessionId)
      released(sessionId)
    }
  }

  const withPreviewCheck = <T>(sessionId: string, run: () => Promise<T>) =>
    besideOthers(previewChecks, previewCheckLimit, sessionId, run)
  const withGuestStep = <T>(sessionId: string, run: () => Promise<T>) =>
    besideOthers(guestSteps, Number.POSITIVE_INFINITY, sessionId, run)

  /** Runs beside other uses of the guest, never beside a lifecycle operation. */
  async function besideOthers<T>(
    held: Map<string, number>,
    limit: number,
    sessionId: string,
    run: () => Promise<T>
  ): Promise<T> {
    const pending = held.get(sessionId) ?? 0
    if (inFlight.has(sessionId) || pending >= limit)
      throw new ExecutionError(
        'context_unavailable',
        'Another sandbox operation is in progress.',
        true
      )
    held.set(sessionId, pending + 1)
    try {
      return await run()
    } finally {
      const remaining = held.get(sessionId)! - 1
      if (remaining) held.set(sessionId, remaining)
      else held.delete(sessionId)
      released(sessionId)
    }
  }

  /** The services whose approval this process already made sure of in sbx's credentials. */
  const signInAllowed = new Set<string>()
  /**
   * Adds the sign-in approvals the chosen kits need (Claude Code: anthropic, Codex: openai) to
   * sbx's credentials before a create, once per service per process.
   */
  function allowSignIn(kits: readonly string[]): void {
    const file = input.credentialsFile
    if (!file) return
    for (const service of signInServices(kits)) {
      if (signInAllowed.has(service)) continue
      signInAllowed.add(service)
      ensureBinding(file, service)
    }
  }

  /**
   * The Claude Code folder a project's sandboxes share, made owner-only on first use; undefined
   * when it cannot be. It holds chats, settings and hooks, so no other project's sandbox sees it.
   */
  function projectClaudeHome(projectId: string): string | undefined {
    const root = input.claudeHome
    if (!root || !root.startsWith('/') || root.includes(':') || root.includes(',')) return undefined
    const dir = join(root, createHash('sha256').update(projectId).digest('hex').slice(0, 32))
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      return statSync(dir).isDirectory() ? dir : undefined
    } catch {
      return undefined
    }
  }

  /** What a warm sandbox was made for; a session claims it only when all of it matches. */
  type WarmSpec = Readonly<{
    projectId: string
    basePath: string
    source: SandboxSource
    kits: readonly string[]
  }>
  const sameSpec = (record: SandboxRecord, spec: WarmSpec, kits: readonly string[]) =>
    record.apart === true &&
    record.projectId === spec.projectId &&
    record.basePath === spec.basePath &&
    record.source === spec.source &&
    (record.kits ?? []).join('\n') === kits.join('\n')
  /** The warm sandbox being made now, so a second request does not make another. */
  let warming: Promise<void> | undefined
  /** What the warm sandbox being made now is for: a session with the same choices waits for it. */
  let warmingSpec: WarmSpec | undefined
  /** The warm sandbox this process is making; reconcile leaves it alone until that finishes. */
  let liveWarm: string | undefined
  /** Keeps a second session from claiming or replacing the warm sandbox while it is checked. */
  let takingWarm = false

  /** Removes the warm sandbox and its clone refs. Keep its record when removal is unproven. */
  async function dropWarm(): Promise<boolean> {
    const record = input.store.get(WARM_ID)
    if (!record) return true
    if (!(await removeHalfMade(record.name))) return false
    await cleanBaseRefs(record).catch(() => undefined)
    if (input.store.get(WARM_ID)?.name === record.name) input.store.delete(WARM_ID)
    return true
  }

  /**
   * Makes the warm sandbox for `spec` in the background, replacing one made for anything else.
   * Only `clone` and `folder` sessions: a `worktree` session needs its own host worktree at create,
   * and a `forge` one clones in the guest. Never throws.
   */
  async function prewarm(spec: WarmSpec): Promise<void> {
    if (input.warm === false) return
    if (spec.source !== 'clone' && spec.source !== 'folder') return
    if (warming || takingWarm) return
    let kits: readonly string[]
    try {
      kits = spec.kits.map(safeKit)
    } catch {
      return
    }
    const current = input.store.get(WARM_ID)
    if (current && current.state !== 'creating' && sameSpec(current, spec, kits)) return
    warmingSpec = spec
    warming = (async () => {
      if (!(await dropWarm())) return
      const name = `adea-warm-${randomBytes(6).toString('hex')}`
      liveWarm = name
      allowSignIn(kits)
      const claudeHome = kits.some((kit) => CLAUDE_KIT.test(kit))
        ? projectClaudeHome(spec.projectId)
        : undefined
      const record: SandboxRecord = {
        sessionId: WARM_ID,
        projectId: spec.projectId,
        name,
        source: spec.source,
        basePath: spec.basePath,
        branch: `adea/${name}`,
        state: 'creating',
        archived: false,
        panes: [],
        ports: [],
        generation: 1,
        updatedAt: now().toISOString(),
        kits,
        apart: true,
        ...(claudeHome ? { claudeHome } : {}),
      }
      input.store.put(record)
      const shared = claudeHome ? [`${claudeHome}:${GUEST_CLAUDE_HOME}`] : []
      const kitArgs = kits.flatMap((kit) => ['--kit', kit])
      const made = await input
        .sbx(
          spec.source === 'clone'
            ? [
                'create',
                '--clone',
                '--name',
                name,
                ...kitArgs,
                ...NO_MCP_SERVERS,
                'shell',
                spec.basePath,
                ...shared,
              ]
            : [
                'create',
                '--name',
                name,
                ...kitArgs,
                ...NO_MCP_SERVERS,
                'shell',
                spec.basePath,
                ...shared,
              ],
          { timeoutMs: 600_000 }
        )
        .catch(() => undefined)
      if (made?.exitCode !== 0 || input.store.get(WARM_ID)?.name !== name) {
        if (input.store.get(WARM_ID)?.name === name) await dropWarm()
        else if (await removeHalfMade(name)) await cleanBaseRefs(record).catch(() => undefined)
        return
      }
      save(record, { state: 'running' })
    })()
      .catch(() => undefined)
      .finally(() => {
        liveWarm = undefined
        warming = undefined
        warmingSpec = undefined
      })
    return warming
  }

  /**
   * Starts the warm sandbox again when it is stopped (the computer restarted, or Docker Sandboxes
   * did), so the next session finds it running; forgets one that is gone. Best effort, in the
   * background: the app calls it once Dev starts.
   */
  async function warmUp(): Promise<void> {
    const record = input.store.get(WARM_ID)
    if (!record || record.state === 'creating' || input.warm === false) return
    // Made before sandboxes were kept apart: no session claims it.
    if (!record.apart) {
      await dropWarm()
      return
    }
    const entry = await listed(record.name)
    if (entry === 'unknown') return
    if (entry === 'missing') {
      await cleanBaseRefs(record).catch(() => undefined)
      if (input.store.get(WARM_ID)?.name === record.name) input.store.delete(WARM_ID)
      return
    }
    if (entry.state === 'running') return
    const started = await input
      .sbx(['run', '-d', '--name', record.name], { timeoutMs: 300_000 })
      .catch(() => undefined)
    if (started?.exitCode === 0) await awaitSandboxRemote(record)
  }

  async function prewarmProject(
    request: Readonly<{ projectId: string; source: SandboxSource; kits: readonly string[] }>
  ): Promise<void> {
    if (input.warm === false || warming || takingWarm) return
    if (request.source !== 'clone' && request.source !== 'folder') return
    // Already made for this project and these choices: nothing to ask Docker Sandboxes (this runs
    // after every preferences save).
    let kits: readonly string[]
    try {
      kits = request.kits.map(safeKit)
    } catch {
      return
    }
    const current = input.store.get(WARM_ID)
    if (
      current &&
      current.apart &&
      current.projectId === request.projectId &&
      current.source === request.source &&
      (current.kits ?? []).join('\n') === kits.join('\n')
    )
      return
    let status: DockerSandboxesStatus | undefined
    try {
      status = await input.docker()
    } catch {
      return
    }
    if (sandboxCapability(status).state !== 'ready') return
    const repo = input.worktrees
      .listRepos(input.scope)
      .find(
        (entry) =>
          entry.projectIds.includes(request.projectId) &&
          entry.kind === 'git' &&
          entry.layout !== 'bare_managed' &&
          entry.lifecycle !== 'unavailable'
      )
    if (!repo) return
    const primary = await input.worktrees
      .ensurePrimaryWorktree({ scope: input.scope, repoId: repo.id })
      .catch(() => undefined)
    if (!primary || !isMainCheckout(primary.canonicalRoot)) return
    await prewarm({
      projectId: request.projectId,
      basePath: primary.canonicalRoot,
      source: request.source,
      kits: request.kits,
    })
  }

  async function releaseWarm(known: (projectId: string) => boolean): Promise<void> {
    await warming
    const record = input.store.get(WARM_ID)
    if (record && !takingWarm && !known(record.projectId)) await dropWarm()
  }

  /**
   * The warm sandbox, taken for a session when it was made for the same project and choices: one
   * being made for them is waited for (the rest of its create, never a second create beside it),
   * and a stopped one is started first.
   */
  async function takeWarm(spec: WarmSpec): Promise<SandboxRecord | undefined> {
    let kits: readonly string[]
    try {
      kits = spec.kits.map(safeKit)
    } catch {
      return undefined
    }
    if (warming && warmingSpec) {
      const pending = warmingSpec
      const same =
        pending.projectId === spec.projectId &&
        pending.basePath === spec.basePath &&
        pending.source === spec.source &&
        pending.kits.join('\n') === spec.kits.join('\n')
      if (!same) return undefined
      await warming
    }
    const record = input.store.get(WARM_ID)
    if (takingWarm || !record || record.state === 'creating' || !sameSpec(record, spec, kits))
      return undefined
    takingWarm = true
    try {
      const entry = await listed(record.name)
      if (entry === 'unknown') return undefined
      if (entry === 'missing') {
        await cleanBaseRefs(record).catch(() => undefined)
        input.store.delete(WARM_ID)
        return undefined
      }
      if (entry.state !== 'running') {
        const started = await input
          .sbx(['run', '-d', '--name', record.name], { timeoutMs: 300_000 })
          .catch(() => undefined)
        if (started?.exitCode !== 0) return undefined
        await awaitSandboxRemote(record)
      }
      input.store.delete(WARM_ID)
      return record
    } finally {
      takingWarm = false
    }
  }

  function save(record: SandboxRecord, changes: Partial<SandboxRecord>): SandboxRecord {
    const next: SandboxRecord = { ...record, ...changes, updatedAt: now().toISOString() }
    input.store.put(next)
    return next
  }

  function contextOf(
    record: SandboxRecord,
    state: SessionExecutionContext['state']
  ): SessionExecutionContext {
    return {
      sessionId: record.sessionId,
      projectId: record.projectId,
      hostId,
      mode: 'sandbox',
      ...(record.access === 'locked_read_only' ? { access: record.access } : {}),
      resource: {
        kind: 'sandbox',
        sandboxId: record.name,
        name: record.name,
        guestPath: record.guestPath ?? '',
        ...(record.guestShell ? { shell: record.guestShell } : {}),
      },
      state,
      generation: record.generation,
    }
  }

  /** The session's own record, proven to be the sandbox the context names. */
  function requireRecord(context: SessionExecutionContext): SandboxRecord {
    assertExecutionUnchanged(
      { hostId: assertOwnHost(context.hostId, input.scope), mode: context.mode },
      { hostId, mode: 'sandbox' }
    )
    if (context.resource.kind !== 'sandbox')
      throw new ExecutionError('context_unavailable', 'a Sandbox session works in a sandbox')
    const record = input.store.get(context.sessionId)
    if (!record || record.state === 'removed' || record.name !== context.resource.sandboxId)
      throw new ExecutionError('context_unavailable', 'the session sandbox is gone')
    if (record.guestPath && record.guestPath !== context.resource.guestPath)
      throw new ExecutionError('context_unavailable', 'the session sandbox moved')
    // The record's access is the launch's; a context that says otherwise is not this session.
    assertExecutionUnchanged(
      { hostId, mode: 'sandbox', access: record.access },
      { hostId, mode: 'sandbox', access: context.access }
    )
    return record
  }

  /** Whether this host can start a locked review (adea#452), given its Docker Sandboxes state. */
  function lockedCapability(
    target: SessionExecutionContext['hostId'],
    status: DockerSandboxesStatus | undefined
  ): LockedReviewCapability {
    return lockedReviewCapability(
      {
        hostId: target,
        reachable: true,
        platform: input.lockedReview?.platform ?? process.platform,
        arch: input.lockedReview?.arch ?? process.arch,
        mode: 'sandbox',
        sandboxReady: sandboxCapability(status).state === 'ready',
        ...(status?.version ? { runnerVersion: status.version } : {}),
      },
      input.lockedReview?.qualifications
    )
  }

  /** Refuses a change a locked review may not make, with that action's reason. */
  function refuseLocked(
    context: SessionExecutionContext,
    action: 'edit_file' | 'stage' | 'open_port'
  ): void {
    const record = input.store.get(context.sessionId)
    if (
      sessionAccessOf(context) === 'locked_read_only' ||
      sessionAccessOf(record) === 'locked_read_only'
    )
      throw new LockedReviewError(action)
  }

  /** Docker Sandboxes' network policy as it stands, or undefined when it cannot be read. */
  async function networkRules(): Promise<readonly RunnerNetworkRule[] | undefined> {
    const result = await sbx(['policy', 'ls', '--json'], 30_000)
    return result.exitCode === 0 ? parseSbxNetworkPolicy(result.stdout) : undefined
  }

  /**
   * Locks a locked review's sandbox to its model provider and proves the lock before anything uses
   * it: the runner lists every mount read-only with the project's source among them, every other
   * host its policy allows is denied for this sandbox and the policy read again says so, and the
   * guest's lock check finds the source unwritable, no credential and those hosts refused. A new
   * sandbox that is not proven is removed and the start fails; a restarted one is stopped again.
   * Neither is ever handed out unlocked.
   */
  async function proveLocked(record: SandboxRecord): Promise<void> {
    const fail = (reason: LockedProofFailure) =>
      new ProviderExecutionError('host_read_only', LOCKED_PROOF_MESSAGES[reason], 'lock_unproven')
    const entry = await listed(record.name)
    const mounts = entry === 'missing' || entry === 'unknown' ? undefined : entry.mounts
    const mountFailure = proveLockedMounts(mounts)
    if (mountFailure) throw fail(mountFailure)
    const wanted = lockedNetworkDenies(await networkRules(), record.name)
    if ('failure' in wanted) throw fail(wanted.failure)
    if (wanted.denies.length > 0) {
      const denied = await sbx(
        ['policy', 'deny', 'network', '--sandbox', record.name, wanted.denies.join(',')],
        60_000
      )
      if (denied.exitCode !== 0) throw fail('network_open')
    }
    // Read again rather than trusted: what the policy says now, then what the guest can reach.
    const networkFailure = proveLockedNetwork(await networkRules(), record.name)
    if (networkFailure) throw fail(networkFailure)
    const probe = await guest(record.name, LOCKED_GUEST_PROBE, [LOCKED_SOURCE_TARGET], 90_000)
    const probeFailure = readLockedGuestProbe(probe.exitCode, probe.stdout)
    if (probeFailure) throw fail(probeFailure)
  }

  async function runningGuest(context: SessionExecutionContext, ownsLifecycle: boolean) {
    const record = requireRecord(ownsLifecycle ? context : routableExecutionContext(context))
    if (record.state !== 'running' || !record.guestPath)
      throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
    // Exec would start a stopped sandbox, so first confirm this named guest is running.
    const entry = await listed(record.name)
    if (entry === 'unknown')
      throw new ExecutionError('host_offline', 'Docker Sandboxes could not confirm the guest state')
    if (entry === 'missing' || entry.state !== 'running')
      throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
    if (
      (!ownsLifecycle && inFlight.has(context.sessionId)) ||
      requireRecord(context).generation !== context.generation
    )
      throw new ExecutionError('stale_context', 'The session sandbox changed. Refresh the session.')
    return { name: record.name, guestPath: record.guestPath }
  }

  async function sbx(
    args: readonly string[],
    timeoutMs?: number,
    maxOutput?: number
  ): Promise<SbxResult> {
    try {
      return await input.sbx(args, {
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(maxOutput ? { maxOutput } : {}),
      })
    } catch (error) {
      throw new ProviderExecutionError(
        'prerequisite_missing',
        error instanceof Error ? error.message : 'Docker Sandboxes could not be run',
        'sbx_unavailable'
      )
    }
  }

  /** `sbx exec <name> sh -c <script> sh <args…>`: arguments never become shell text. */
  function guest(
    name: string,
    script: string,
    args: readonly string[] = [],
    timeoutMs?: number,
    maxOutput?: number
  ) {
    return sbx(['exec', name, 'sh', '-c', script, 'sh', ...args], timeoutMs, maxOutput)
  }

  /** What the session changed, one line per file: many, when nothing ignores `node_modules`. */
  const readWork = (record: SandboxRecord, timeoutMs?: number) =>
    guest(
      record.name,
      WORK_STATUS_SCRIPT,
      [record.guestPath!, record.baseSha ?? ''],
      timeoutMs,
      READ_MAX_OUTPUT
    )

  /**
   * A guest script whose whole answer is a delete's export: a larger cap, never cut silently, and
   * kept byte for byte (`exportBytes`), since a patch of a file that is not UTF-8 is not either.
   */
  async function guestExport(name: string, script: string, args: readonly string[]) {
    try {
      return await input.sbx(['exec', name, 'sh', '-c', script, 'sh', ...args], {
        timeoutMs: 300_000,
        maxOutput: EXPORT_MAX_OUTPUT,
        stdoutEncoding: 'latin1',
      })
    } catch (error) {
      throw new ProviderExecutionError(
        'prerequisite_missing',
        error instanceof Error ? error.message : 'Docker Sandboxes could not be run',
        'sbx_unavailable'
      )
    }
  }

  async function listed(name: string): Promise<SbxListEntry | 'missing' | 'unknown'> {
    let result: SbxResult
    try {
      result = await input.sbx(['ls', '--json'])
    } catch {
      return 'unknown'
    }
    if (result.exitCode !== 0) return 'unknown'
    return findSbxEntry(result.stdout, name)
  }

  /** The counts of `OTHER_COMMITS_SCRIPT`; undefined when the guest does not answer them. */
  async function otherCommits(
    record: SandboxRecord
  ): Promise<Readonly<{ others: number; merges: number }> | undefined> {
    const result = await guest(
      record.name,
      OTHER_COMMITS_SCRIPT,
      [record.guestPath!, record.baseSha ?? ''],
      300_000
    )
    const counts = /^(\d+) (\d+)$/.exec(result.stdout.trim())
    if (result.exitCode !== 0 || !counts) return undefined
    return { others: Number(counts[1]), merges: Number(counts[2]) }
  }

  /** `sbx rm --force`, then proof: true only when the sandbox is gone. */
  async function removeHalfMade(name: string): Promise<boolean> {
    const removed = await input.sbx(['rm', '--force', name]).catch(() => undefined)
    if (removed?.exitCode === 0) return true
    return (await listed(name)) === 'missing'
  }

  /** What a create that never finished left in the project, once its sandbox is gone. */
  async function cleanHalfMade(record: SandboxRecord, justMade = false): Promise<void> {
    await cleanBaseRefs(record).catch(() => undefined)
    const worktree = record.worktreePath
    if (!worktree) return
    const git = (...args: string[]) => input.git(args, record.basePath).catch(() => undefined)
    if (justMade) {
      // A worktree made for the create holds nothing yet: it goes with the sandbox.
      await git('worktree', 'remove', '--force', '--', worktree)
    } else {
      // Left for a while, it may have been worked in: its files and commits are the person's.
      const removed = await git('worktree', 'remove', '--', worktree)
      if (removed?.exitCode !== 0) return
      const branch = `refs/heads/${record.branch}`
      const own = await git('rev-list', '-n1', branch, '--not', `--exclude=${branch}`, '--all')
      if (own?.exitCode !== 0 || own.stdout.trim()) return
    }
    await git('branch', '-D', record.branch)
  }

  async function reconcile(): Promise<readonly string[]> {
    const pending = input.store
      .list()
      .filter(
        (record) =>
          record.state === 'creating' &&
          !inFlight.has(record.sessionId) &&
          !(record.sessionId === WARM_ID && record.name === liveWarm)
      )
    if (pending.length === 0) return []
    let result: SbxResult
    try {
      result = await input.sbx(['ls', '--json'])
    } catch {
      return []
    }
    if (result.exitCode !== 0) return []
    const present = readSbxListNames(result.stdout)
    if (!present) return []
    const gone: string[] = []
    for (const record of pending) {
      if (inFlight.has(record.sessionId)) continue
      if (present.has(record.name) && !(await removeHalfMade(record.name))) continue
      // Checked again: a create may have started for this session while `sbx` answered.
      if (inFlight.has(record.sessionId)) continue
      await cleanHalfMade(record)
      input.store.delete(record.sessionId)
      gone.push(record.name)
    }
    return gone
  }

  /**
   * After `sbx run -d` brings a stopped clone sandbox back, its `sandbox-<name>` remote in the
   * base repository answers a moment later, and an `sbx exec` before then warns that the host
   * remote "is not ready" in the pane (#336 Ubuntu run). Restart waits for the remote to answer,
   * a bounded while, before any pane launches. Best effort: a remote that never answers only
   * leaves the warning.
   */
  async function awaitSandboxRemote(record: SandboxRecord): Promise<void> {
    if (!hasOwnClone(record)) return
    const sleep =
      input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (let attempt = 0; attempt < REMOTE_READY_ATTEMPTS; attempt += 1) {
      const answered = await input
        .git(['ls-remote', '--heads', `sandbox-${record.name}`], record.basePath)
        .catch(() => undefined)
      if (answered?.exitCode === 0) return
      await sleep(REMOTE_READY_INTERVAL_MS)
    }
  }

  /** The guest's repository at `path`, empty when it has none; undefined when it did not answer. */
  async function guestTopLevel(name: string, path: string): Promise<string | undefined> {
    const result = await guest(name, 'cd "$1" && git rev-parse --show-toplevel || echo', [
      path,
    ]).catch(() => undefined)
    return result?.exitCode === 0 ? lastLine(result.stdout) : undefined
  }

  async function forgeUrl(basePath: string, remote: string | undefined): Promise<string> {
    let url = remote ? forgeCloneUrl(remote) : undefined
    if (!url) {
      const read = await input.git(['remote', 'get-url', 'origin'], basePath)
      if (read.exitCode === 0) url = forgeCloneUrl(read.stdout)
    }
    if (!url)
      throw new ExecutionError(
        'unsupported_mode',
        'this project has no forge remote the sandbox can clone over https'
      )
    return url
  }

  /**
   * A `worktree` session's host worktree: made once, on the session's branch from its ref, in
   * ADEA's worktree folder for the repository, and kept in the record before the sandbox is made.
   */
  async function hostWorktree(record: SandboxRecord): Promise<SandboxRecord> {
    if (record.worktreePath) return record
    let base: string | undefined
    try {
      base = input.worktreeBaseDir?.(record.basePath)
    } catch (error) {
      throw failure('sbx_failed', (error as { message?: string } | undefined)?.message)
    }
    if (!base) throw failure('sbx_failed', 'this computer has no folder for new worktrees')
    const path = join(base, record.name)
    const made = await input.git(
      ['worktree', 'add', '-b', record.branch, '--', path, record.ref ?? 'HEAD'],
      record.basePath
    )
    if (made.exitCode !== 0)
      throw failure('sbx_failed', made.stderr.trim() || 'git worktree add failed')
    return save(record, { worktreePath: path })
  }

  /** Syncs of a session's worktree run one after another. */
  const syncs = new Map<string, Promise<boolean>>()
  /** The guest commit each session's worktree was last asked to follow. */
  const seenHeads = new Map<string, string>()

  /** When each session's uncommitted files were last saved by a read. */
  const savedAt = new Map<string, number>()

  /** The guest's checkout was read: a `worktree` session's worktree and saved files follow it. */
  function noteHead(sessionId: string, head: string | undefined, dirty?: boolean): void {
    const record = input.store.get(sessionId)
    if (!record?.worktreeSync) return
    if (head && seenHeads.get(sessionId) !== head) {
      seenHeads.set(sessionId, head)
      if (head !== (record.syncedSha ?? record.baseSha)) void syncWorktree(sessionId)
    }
    if (dirty === undefined || (!dirty && !record.unsavedSha)) return
    if (Date.now() - (savedAt.get(sessionId) ?? 0) < UNSAVED_EVERY_MS) return
    savedAt.set(sessionId, Date.now())
    void queueSync(sessionId, () => saveEditsNow(sessionId))
  }

  /**
   * Copies a `worktree` session's uncommitted files into the project (`unsavedRef`), so they outlive
   * a sandbox removed outside ADEA. True once the project has them, or there are none.
   */
  async function saveEditsNow(sessionId: string): Promise<boolean> {
    const record = input.store.get(sessionId)
    if (!record?.worktreeSync || !record.guestPath) return false
    const made = await guest(record.name, UNSAVED_SCRIPT, [record.guestPath], 120_000)
    const sha = lastLine(made.stdout)
    if (made.exitCode !== 0) return false
    const ref = unsavedRef(record.name)
    if (sha === 'clean') {
      if (!record.unsavedSha) return true
      const dropped = await input.git([...QUIET_GIT, 'update-ref', '-d', ref], record.basePath)
      if (dropped.exitCode !== 0) return false
    } else {
      if (!/^[0-9a-f]{40,64}$/.test(sha)) return false
      if (sha === record.unsavedSha) return true
      const fetched = await input.git(
        [...QUIET_GIT, 'fetch', '-q', `sandbox-${record.name}`, `+refs/adea/unsaved:${ref}`],
        record.basePath
      )
      if (fetched.exitCode !== 0) return false
    }
    const latest = input.store.get(sessionId)
    if (latest?.name === record.name)
      save(latest, { unsavedSha: sha === 'clean' ? undefined : sha })
    return true
  }

  /**
   * Brings a `worktree` session's commits to its host worktree: fetched from the running sandbox's
   * remote, then checked out there, while the worktree is still on the session's branch. Changes
   * the person made in it are kept: where they are in the way, the commits wait in ADEA's handoff
   * ref. No hook runs for it. True once the worktree has every commit of the guest's branch.
   */
  function syncWorktree(sessionId: string): Promise<boolean> {
    return queueSync(sessionId, () => syncWorktreeNow(sessionId))
  }

  function queueSync(sessionId: string, step: () => Promise<boolean>): Promise<boolean> {
    const next = (syncs.get(sessionId) ?? Promise.resolve(false))
      .then(step)
      .catch(() => false)
      .finally(() => {
        if (syncs.get(sessionId) === next) syncs.delete(sessionId)
      })
    syncs.set(sessionId, next)
    return next
  }

  async function syncWorktreeNow(sessionId: string): Promise<boolean> {
    const record = input.store.get(sessionId)
    const worktree = record?.worktreePath
    if (!record || !worktree || !hasOwnClone(record)) return false
    const target = await fetchBranch(record)
    if (!target) return false
    const git = (...args: string[]) => input.git([...QUIET_GIT, ...args], worktree)
    const [branch, head, wanted] = await Promise.all([
      git('symbolic-ref', '-q', 'HEAD'),
      git('rev-parse', '-q', '--verify', 'HEAD'),
      git('rev-parse', '-q', '--verify', target),
    ])
    if (branch.exitCode !== 0 || branch.stdout.trim() !== `refs/heads/${record.branch}`)
      return false
    if (head.exitCode !== 0 || wanted.exitCode !== 0) return false
    const at = head.stdout.trim()
    const sha = wanted.stdout.trim()
    if (at !== sha) {
      // On the commit the last sync left, the guest may have amended or rebased its own commits.
      const moved =
        at === (record.syncedSha ?? record.baseSha)
          ? await git('reset', '-q', '--keep', sha)
          : await git('merge', '-q', '--ff-only', '--no-autostash', sha)
      if (moved.exitCode !== 0) return false
    }
    const latest = input.store.get(sessionId)
    if (latest?.name === record.name && latest.syncedSha !== sha) save(latest, { syncedSha: sha })
    return true
  }

  /** Whether the guest's checkout is on the commit its host worktree was synced to. */
  async function onSyncedCommit(record: SandboxRecord): Promise<boolean> {
    const head = await guest(record.name, 'cd "$1" && git rev-parse -q --verify HEAD', [
      record.guestPath!,
    ]).catch(() => undefined)
    const synced = input.store.get(record.sessionId)?.syncedSha
    return head?.exitCode === 0 && synced !== undefined && lastLine(head.stdout) === synced
  }

  /** Fetches the guest's branch into ADEA's handoff ref, which it answers; it must be running. */
  async function fetchBranch(record: SandboxRecord): Promise<string | undefined> {
    const target = `refs/adea/sandboxes/${record.name}/${record.branch}`
    const fetched = await input
      .git(
        [
          ...QUIET_GIT,
          'fetch',
          '-q',
          `sandbox-${record.name}`,
          `+refs/heads/${record.branch}:${target}`,
        ],
        record.basePath
      )
      .catch(() => undefined)
    return fetched?.exitCode === 0 ? target : undefined
  }

  /** Creates, detaches and provisions the sandbox; throws a labelled failure. */
  async function provision(
    initial: SandboxRecord,
    repoRemote: string | undefined,
    kits: readonly string[] = [],
    /** A warm sandbox made for this project and these choices: claimed instead of a create. */
    warm?: SandboxRecord
  ): Promise<SandboxRecord> {
    let record = initial
    if (warm)
      record = save(record, {
        name: warm.name,
        ...(warm.claudeHome ? { claudeHome: warm.claudeHome } : {}),
      })
    const { name } = record
    if (record.source === 'worktree') record = await hostWorktree(record)
    // The chosen harnesses: Docker's agent kits, layered on the shell sandbox. Recorded, so a
    // harness launch knows whether the sandbox has it.
    const kitArgs = kits.flatMap((kit) => ['--kit', safeKit(kit)])
    record = save(record, { kits: [...kits] })
    // One Claude Code sign-in for a project's sandboxes: an extra `host:guest` mount
    // after the workspace (sbx 0.55 takes `--mount` only for a path a kit declares). A `forge`
    // sandbox has no workspace mount to put it after, so it keeps its own sign-in.
    allowSignIn(kits)
    // A locked review keeps its own sign-in: the shared folder is a writable folder of this host.
    const claudeHome =
      record.source !== 'forge' &&
      sessionAccessOf(record) !== 'locked_read_only' &&
      kits.some((kit) => CLAUDE_KIT.test(kit))
        ? projectClaudeHome(record.projectId)
        : undefined
    const shared = claudeHome ? [`${claudeHome}:${GUEST_CLAUDE_HOME}`] : []
    if (!warm) {
      if (claudeHome) record = save(record, { claudeHome })
      // `sbx create` starts the sandbox, detached: it keeps running when every client is gone.
      const created = await sbx(
        hasOwnClone(record)
          ? [
              'create',
              '--clone',
              '--name',
              name,
              ...kitArgs,
              // sbx puts a placeholder GH_TOKEN in every guest; a locked one gets none.
              ...(sessionAccessOf(record) === 'locked_read_only' ? ['-e', 'GH_TOKEN='] : []),
              ...NO_MCP_SERVERS,
              'shell',
              record.basePath,
              ...shared,
            ]
          : [
              'create',
              '--name',
              name,
              ...kitArgs,
              ...NO_MCP_SERVERS,
              'shell',
              ...(record.source === 'folder' ? [record.basePath] : []),
              ...shared,
            ],
        600_000
      )
      if (created.exitCode !== 0) {
        // The mounted folders' own names (ADEA's are under `worktrees`) say nothing of the cause.
        const said = [record.worktreePath, record.basePath].reduce<string>(
          (text, path) => (path ? text.replaceAll(path, ' ') : text),
          outputOf(created)
        )
        throw failure(classifySbxFailure(said), outputOf(created))
      }
    }

    let selected: SbxResult
    if (record.source === 'folder') {
      // Mounted at its own path, or on Windows below its drive's letter. The guest user may not own the host's files, and git refuses a
      // repository another user owns: this sandbox's git trusts its mounts.
      selected = await guest(
        name,
        [
          'set -e',
          'git config --global --add safe.directory "$1"',
          'cd "$1"',
          CODEX_NO_UPDATE_CHECK_LINE,
          GUEST_TRUST_LINES,
          LOGIN_SHELL_LINE,
          'git rev-parse HEAD',
          'git rev-parse --show-toplevel',
        ].join('\n'),
        [guestMountPath(record.basePath)],
        300_000
      )
    } else if (hasOwnClone(record)) {
      // One guest call: each `sbx exec` costs a round trip into the sandbox.
      selected = await guest(
        name,
        [
          'set -e',
          'cd "$(git rev-parse --show-toplevel)"',
          'if [ -n "$1" ]; then git fetch -q "$3" "$1"; git checkout -q -B "$2" FETCH_HEAD',
          'else git checkout -q -B "$2"; fi',
          CODEX_NO_UPDATE_CHECK_LINE,
          GUEST_TRUST_LINES,
          LOGIN_SHELL_LINE,
          'git rev-parse HEAD',
          'git rev-parse --show-toplevel',
        ].join('\n'),
        // A warm clone was taken earlier: without a ref it starts from the project's HEAD now. A
        // worktree's branch was just made from the ref: both start on the same commit.
        [
          record.worktreePath
            ? `refs/heads/${record.branch}`
            : (record.ref ?? (warm ? 'HEAD' : '')),
          record.branch,
          GUEST_SOURCE,
        ],
        300_000
      )
    } else {
      const url = await forgeUrl(record.basePath, repoRemote)
      selected = await guest(
        name,
        [
          'set -e',
          'GIT_TERMINAL_PROMPT=0 git clone -q -- "$1" "$2"',
          'cd "$2"',
          'if [ -n "$3" ]; then git fetch -q origin "$3"; git checkout -q -B "$4" FETCH_HEAD',
          'else git checkout -q -B "$4"; fi',
          CODEX_NO_UPDATE_CHECK_LINE,
          GUEST_TRUST_LINES,
          LOGIN_SHELL_LINE,
          'git rev-parse HEAD',
          'git rev-parse --show-toplevel',
        ].join('\n'),
        [url, 'workspace', record.ref ?? '', record.branch],
        600_000
      )
    }
    if (selected.exitCode !== 0)
      throw failure(classifySbxFailure(outputOf(selected)), outputOf(selected))
    const lines = selected.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const guestPath = lines.at(-1) ?? ''
    const baseSha = lines.at(-2)
    if (!guestPath.startsWith('/')) throw failure('sbx_failed', 'the guest named no working folder')

    // The guest user's login shell, which each pane runs: pane tabs are named for it, not the
    // host's shell, and only bash gets ADEA's wrapper.
    const login = lines.find((line) => line.startsWith(SHELL_MARK))
    const guestShell = guestShellName(login?.slice(SHELL_MARK.length) ?? '')
    return save(record, {
      state: 'running',
      guestPath,
      ...(guestShell ? { guestShell } : {}),
      ...(baseSha && /^[0-9a-f]{40,64}$/.test(baseSha) ? { baseSha } : {}),
      generation: record.generation + 1,
    })
  }

  async function resume(
    context: SessionExecutionContext,
    ownsLifecycle = false
  ): Promise<SessionExecutionContext> {
    let record: SandboxRecord
    try {
      record = requireRecord(context)
    } catch (error) {
      if (error instanceof ExecutionError && error.code === 'context_unavailable')
        return { ...context, state: 'failed', generation: context.generation + 1 }
      throw error
    }
    if (record.archived) return contextOf(record, 'archived')
    if (!ownsLifecycle && inFlight.has(context.sessionId)) return contextOf(record, 'preparing')
    if (record.state === 'creating') return contextOf(record, 'failed')
    const entry = await listed(record.name)
    if (!ownsLifecycle) {
      const current = requireRecord(context)
      if (inFlight.has(context.sessionId)) return contextOf(current, 'preparing')
      if (current.generation !== record.generation) return contextOf(current, 'unknown')
    }
    if (entry === 'unknown') return contextOf(record, 'unknown')
    if (entry === 'missing')
      return contextOf(save(record, { generation: record.generation + 1 }), 'failed')
    if (entry.state !== 'running') {
      // Stopped under the session: the guest's processes and shells are gone.
      if (record.state === 'running')
        record = save(record, {
          state: 'stopped',
          stoppedBy: 'outside',
          generation: record.generation + 1,
        })
      return contextOf(record, 'stopped')
    }
    if (record.state === 'stopped')
      record = save(running(record), { generation: record.generation + 1 })
    // The exact working folder or nothing.
    const top = record.guestPath ? await guestTopLevel(record.name, record.guestPath) : ''
    if (top === undefined) return contextOf(record, 'unknown')
    if (top !== record.guestPath) return contextOf(record, 'failed')
    return contextOf(record, 'ready')
  }

  async function removePort(record: SandboxRecord, port: SandboxRecord['ports'][number]) {
    const result = await sbx([
      'port',
      'unpublish',
      record.name,
      `${port.hostPort}:${port.guestPort}`,
    ])
    if (result.exitCode !== 0 && (await listed(record.name)) !== 'missing')
      throw failure(classifySbxFailure(outputOf(result)), outputOf(result))
    const latest = input.store.get(record.sessionId) ?? record
    return save(latest, { ports: latest.ports.filter((entry) => entry.hostPort !== port.hostPort) })
  }

  async function removeSessionPorts(record: SandboxRecord): Promise<SandboxRecord> {
    for (const port of record.ports) record = await removePort(record, port)
    return record
  }

  async function stopSandbox(record: SandboxRecord): Promise<SandboxRecord> {
    record = await removeSessionPorts(record)
    // Its remote goes with the stop.
    await syncWorktree(record.sessionId)
    await queueSync(record.sessionId, () => saveEditsNow(record.sessionId))
    record = input.store.get(record.sessionId) ?? record
    const stopped = await sbx(['stop', record.name], 300_000)
    if (stopped.exitCode !== 0) {
      const entry = await listed(record.name)
      if (entry === 'missing' || (entry !== 'unknown' && entry.state !== 'running'))
        return save(record, {
          state: 'stopped',
          stoppedBy: 'adea',
          panes: [],
          generation: record.generation + 1,
        })
      throw failure(classifySbxFailure(outputOf(stopped)), outputOf(stopped))
    }
    return save(record, {
      state: 'stopped',
      stoppedBy: 'adea',
      panes: [],
      generation: record.generation + 1,
    })
  }

  async function exportWork(record: SandboxRecord): Promise<SandboxHandoff> {
    const dir = join(input.handoffDir, record.name)
    const exportFailed = (what: string) =>
      new ProviderExecutionError(
        'provider_failed',
        `the sandbox's ${what} could not be exported; it is kept`,
        'export_failed'
      )
    let commitsPath: string | undefined
    let changesPath: string | undefined
    let untrackedPath: string | undefined
    let ref: string | undefined
    // A sandbox already gone holds nothing left to save; any other must answer for its work. A
    // folder session's work is in its folder on this computer already.
    if (!isHostBacked(record) && record.guestPath && (await listed(record.name)) !== 'missing') {
      // Exec starts a stopped sandbox first.
      const status = await readWork(record, 300_000)
      const work = status.exitCode === 0 ? parseWorkStatus(status.stdout) : undefined
      if (!work) throw exportFailed('work')
      const files: Array<[name: string, content: string | Buffer]> = []
      if (work.commits > 0) {
        const commits = await guestExport(
          record.name,
          'cd "$1" && if [ -n "$2" ]; then git format-patch --stdout "$2..HEAD"; else git format-patch --stdout --root HEAD; fi',
          [record.guestPath, record.baseSha ?? '']
        )
        if (commits.exitCode !== 0) throw exportFailed('commits')
        if (commits.stdout.trim()) files.push(['commits.patch', exportBytes(commits.stdout)])
      }
      if (sessionAccessOf(record) !== 'locked_read_only') {
        const more = await otherCommits(record)
        if (!more) throw exportFailed('branches')
        if (more.others + more.merges > 0) {
          const bundle = await guestExport(record.name, BRANCHES_BUNDLE_SCRIPT, [
            record.guestPath,
            record.baseSha ?? '',
          ])
          const bytes = Buffer.from(bundle.stdout.replace(/\s+/g, ''), 'base64')
          if (bundle.exitCode !== 0 || bytes.byteLength === 0) throw exportFailed('branches')
          files.push(['branches.bundle', bytes])
        }
        const submodules = await guestExport(record.name, SUBMODULES_TAR_SCRIPT, [record.guestPath])
        if (submodules.exitCode !== 0) throw exportFailed('submodules')
        const tar = Buffer.from(submodules.stdout.replace(/\s+/g, ''), 'base64')
        if (tar.byteLength > 0) files.push(['submodules.tar', tar])
      }
      // Untracked files first, then the tracked changes, and neither touches the guest's index:
      // staging everything for the diff (`git add -A`) left no untracked file for the tar, so
      // `untracked.tar` came out empty (#336 Q18 recheck).
      if (work.untracked > 0) {
        const tar = await guestExport(record.name, UNTRACKED_TAR_SCRIPT, [record.guestPath])
        const bytes =
          tar.exitCode === 0 ? Buffer.from(tar.stdout.replace(/\s+/g, ''), 'base64') : undefined
        if (!bytes || bytes.byteLength === 0) throw exportFailed('untracked files')
        files.push(
          ['untracked.tar', bytes],
          ['untracked.txt', `${work.untrackedPaths.join('\n')}\n`]
        )
      }
      if (work.uncommitted > 0) {
        let changes = await guestExport(record.name, CHANGES_DIFF_SCRIPT, [record.guestPath])
        if (changes.exitCode === 0 && !changes.stdout.trim())
          changes = await guestExport(record.name, STAGED_DIFF_SCRIPT, [record.guestPath])
        // Untracked files inside a submodule are a change to the status and none to a diff.
        const inSubmodules = files.some(([name]) => name === 'submodules.tar')
        if (changes.exitCode !== 0 || (!changes.stdout.trim() && !inSubmodules))
          throw exportFailed('changes')
        if (changes.stdout.trim()) files.push(['changes.diff', exportBytes(changes.stdout)])
        // A file staged and then changed again has two versions: the diff above holds the last.
        if (sessionAccessOf(record) !== 'locked_read_only' && stagedAndChanged(status.stdout)) {
          const staged = await guestExport(record.name, STAGED_DIFF_SCRIPT, [record.guestPath])
          if (staged.exitCode !== 0) throw exportFailed('staged changes')
          files.push(['staged.diff', exportBytes(staged.stdout)])
        }
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      for (const [name, content] of files) writeFileSync(join(dir, name), content, { mode: 0o600 })
      if (files.some(([name]) => name === 'commits.patch')) commitsPath = join(dir, 'commits.patch')
      if (files.some(([name]) => name === 'changes.diff')) changesPath = join(dir, 'changes.diff')
      if (files.some(([name]) => name === 'untracked.tar'))
        untrackedPath = join(dir, 'untracked.tar')
      // Nothing to export, and that was proven.
      if (files.length === 0) writeFileSync(join(dir, 'empty'), '', { mode: 0o600 })
    }
    // A locked review fetches nothing into the project: its scratch work leaves only as patches.
    if (hasOwnClone(record) && sessionAccessOf(record) !== 'locked_read_only') {
      // The sandbox's own remote (present while it runs), into ADEA's handoff refs. A copy of the
      // branch besides the patches: never instead of them.
      ref = await fetchBranch(record)
      await syncWorktree(record.sessionId)
    }
    return {
      ...(commitsPath ? { commitsPath } : {}),
      ...(changesPath ? { changesPath } : {}),
      ...(untrackedPath ? { untrackedPath } : {}),
      ...(ref ? { ref } : {}),
    }
  }

  /** `refs/sandboxes/*` sbx leaves in the base repository for this sandbox, and its remote. */
  async function cleanBaseRefs(record: SandboxRecord): Promise<void> {
    if (!hasOwnClone(record)) return
    const refs = await input.git(
      ['for-each-ref', '--format=%(refname)', 'refs/sandboxes/'],
      record.basePath
    )
    if (refs.exitCode === 0)
      for (const refname of refs.stdout.split(/\r?\n/).map((line) => line.trim())) {
        if (!refname) continue
        const parts = refname.split('/')
        if (parts.includes(record.name) || parts.includes(`sandbox-${record.name}`))
          await input.git(['update-ref', '-d', refname], record.basePath)
      }
    await input.git(['remote', 'remove', `sandbox-${record.name}`], record.basePath)
  }

  /**
   * Installs ADEA's wrapper in the guest (once per wrapper version) and the pane's key file, and
   * answers where they are. Undefined when the guest could not take them: the pane then runs its
   * shell plain, as a terminal without the wrapper does on the host.
   */
  async function installWrapper(
    record: SandboxRecord,
    pane: string,
    wrapper: GuestShellWrapper
  ): Promise<Readonly<{ dir: string; keyFile: string; cache: string }> | undefined> {
    if (!/^[0-9a-f]{8,64}$/.test(wrapper.version) || !/^[0-9a-f]{16,128}$/.test(wrapper.key))
      return undefined
    const result = await guest(
      record.name,
      [
        'set -e',
        'umask 077',
        'root="$HOME/.adea/shell"',
        'dir="$root/$1"',
        'if [ ! -f "$dir/.installed" ]; then',
        ' mkdir -p "$dir/bash"',
        ' printf %s "$2" | base64 -d > "$dir/bash/init.bash"',
        ' printf %s "$3" | base64 -d > "$dir/pr.sh"',
        ' : > "$dir/.installed"',
        'fi',
        'mkdir -p "$root/keys" "$root/cache"',
        'printf \'%s\\n\' "$4" > "$root/keys/$5"',
        'printf \'%s\\n\' "$HOME"',
      ].join('\n'),
      [
        wrapper.version,
        Buffer.from(wrapper.init, 'utf8').toString('base64'),
        Buffer.from(wrapper.prLookup, 'utf8').toString('base64'),
        wrapper.key,
        pane,
      ],
      60_000
    ).catch(() => undefined)
    const home = result?.exitCode === 0 ? lastLine(result.stdout) : ''
    if (!home.startsWith('/')) return undefined
    const root = `${home}/.adea/shell`
    return {
      dir: `${root}/${wrapper.version}`,
      keyFile: `${root}/keys/${pane}`,
      cache: `${root}/cache`,
    }
  }

  /**
   * What a pane's guest learns about its terminal, as a host terminal's shell does (core-terminals.ts):
   * `sbx exec` passes none of it on its own, so each goes as `-e KEY=value`.
   */
  function guestTerminalEnv(): readonly (readonly [string, string])[] {
    return [
      ['TERM', 'xterm-256color'],
      ['COLORTERM', 'truecolor'],
      ['TERM_PROGRAM', 'Adea'],
      ...Object.entries(terminalAppearanceEnv()),
    ]
  }

  /**
   * The `sbx exec -it` a pane runs: the guest's login shell in the session's guest folder, with a
   * colour terminal (the guest's banner and prompt use 24-bit colour, and `sbx exec` passes no
   * `TERM` or `COLORTERM` of its own), and ADEA's wrapper when `wrapped` names where it is.
   */
  function paneArgs(
    record: SandboxRecord,
    wrapped?: Readonly<{ dir: string; keyFile: string; cache: string; promptMode: string }>
  ): string[] {
    const env = guestTerminalEnv().flatMap(([key, value]) => ['-e', `${key}=${value}`])
    const head = ['exec', '-it', ...env, '-w', record.guestPath!]
    if (wrapped)
      return [
        ...head,
        '-e',
        `ADEA_SHELL_KEY_FILE=${wrapped.keyFile}`,
        '-e',
        `ADEA_SHELL_HELPERS=${wrapped.dir}`,
        '-e',
        `ADEA_SHELL_CACHE=${wrapped.cache}`,
        '-e',
        `ADEA_PROMPT_MODE=${wrapped.promptMode}`,
        '-e',
        'ADEA_SHELL_LOGIN=1',
        // The guest's login banner (Docker's whale) is drawn with autowrap off: a line wider than
        // the pane, or one drawn before the pane's real width reaches the guest, is cut, never
        // wrapped into a split whale.
        '-e',
        'ADEA_SHELL_BANNER_NOWRAP=1',
        // `ls` and `grep` in colour, as a desktop's own bash sets them up: the guest's image
        // leaves them plain. The person's own aliases and LS_COLORS win.
        '-e',
        'ADEA_SHELL_COLORS=1',
        record.name,
        'bash',
        '--init-file',
        `${wrapped.dir}/bash/init.bash`,
        '-i',
      ]
    // The guest user's own login shell, as `sbx exec -it <name> bash` would start it.
    return [...head, record.name, 'sh', '-c', 'exec "${SHELL:-/bin/bash}" -l']
  }

  /** Records the pane, so a sandbox that stops under it reports it lost. */
  function notePane(record: SandboxRecord, paneId: string): SandboxRecord {
    const pane = safePane(paneId)
    return record.panes.includes(pane) ? record : save(record, { panes: [...record.panes, pane] })
  }

  /** The record of a running sandbox a pane can open in. */
  function runningRecord(context: SessionExecutionContext): SandboxRecord {
    const record = requireRecord(routableExecutionContext(context))
    if (record.state !== 'running' || !record.guestPath)
      throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
    return record
  }

  /** A pane without ADEA's wrapper. */
  function launchPane(context: SessionExecutionContext, paneId: string): SandboxPaneLaunch {
    const record = notePane(runningRecord(context), paneId)
    return {
      pane: safePane(paneId),
      wrapped: false,
      ...(record.guestShell ? { shell: record.guestShell } : {}),
      args: paneArgs(record),
    }
  }

  return {
    mode: 'sandbox',

    async capability(facts: ExecutionHostFacts): Promise<ExecutionModeCapability> {
      if (!facts.reachable)
        return {
          mode: 'sandbox',
          state: 'unsupported',
          reason: 'host_offline',
          hint: 'This machine is offline.',
        }
      try {
        assertOwnHost(facts.hostId, input.scope)
      } catch {
        return {
          mode: 'sandbox',
          state: 'unsupported',
          reason: 'host_kind',
          hint: SANDBOX_REMOTE_HINT,
        }
      }
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      return sandboxCapability(status)
    },

    async prepare(request: SandboxPrepareRequest): Promise<SessionExecutionContext> {
      request.signal?.throwIfAborted()
      assertOwnHost(request.hostId, input.scope)
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      const capability = sandboxCapability(status)
      if (capability.state !== 'ready')
        throw new ProviderExecutionError(
          capability.state === 'unsupported' ? 'unsupported_mode' : 'prerequisite_missing',
          capability.hint,
          sandboxCapabilityState(status).state
        )
      const access = sessionAccessOf(request)
      const source = request.source ?? 'clone'
      if (access === 'locked_read_only') {
        // Never an unlocked sandbox instead: a host the rule does not qualify refuses.
        const locked = lockedCapability(request.hostId, status)
        if (locked.state !== 'ready')
          throw new ProviderExecutionError('unsupported_mode', locked.hint, 'locked_unavailable')
        if (source !== 'clone') throw new LockedReviewError('unlocked_source')
      }
      const existing = input.store.get(request.sessionId)
      if (existing && existing.state !== 'removed' && existing.state !== 'creating') {
        // A session's access is bound at its first launch; asking again with other access is a
        // new session, never this one opened up or locked down.
        if (sessionAccessOf(existing) !== access) throw new LockedReviewError('change_access')
        return resume(contextOf(existing, 'unknown'))
      }

      const repo = repoForBase(
        input.worktrees.listRepos(input.scope),
        request.projectId,
        request.basePath
      )
      if (repo.kind !== 'git')
        throw new ExecutionError('unsupported_mode', 'sandboxes need a git repository')
      if (repo.layout === 'bare_managed') throw failure('not_main_checkout', 'bare repository')
      const primary = await input.worktrees
        .ensurePrimaryWorktree({ scope: input.scope, repoId: repo.id })
        .catch(() => undefined)
      if (!primary)
        throw new ExecutionError('context_unavailable', 'the project folder is not a git checkout')
      if (!isMainCheckout(primary.canonicalRoot)) throw failure('not_main_checkout', 'worktree')

      const name = sandboxName(request.sessionId)
      const chosen = request.ref ?? input.defaultBaseRef?.(request.projectId)
      const record: SandboxRecord = {
        sessionId: request.sessionId,
        projectId: request.projectId,
        name,
        source,
        ...(source === 'worktree' ? { worktreeSync: true } : {}),
        ...(access === 'locked_read_only' ? { access } : {}),
        basePath: primary.canonicalRoot,
        ...(chosen ? { ref: safeRef(chosen, 'the ref') } : {}),
        branch: safeRef(request.name ?? `adea/${name}`, 'the branch'),
        state: 'creating',
        archived: false,
        panes: [],
        ports: [],
        generation: 1,
        updatedAt: now().toISOString(),
      }
      // Half-made sandboxes other failed creates left behind, while Docker Sandboxes answers.
      await reconcile()
      // A create a crash or a failed cleanup interrupted left a half-made sandbox under this
      // name: start over only once it is proven gone, else keep its record and refuse.
      const earlier = input.store.get(request.sessionId)
      if (earlier?.state === 'creating') {
        if (!(await removeHalfMade(earlier.name)))
          throw failure('sbx_failed', 'an earlier sandbox for this session could not be removed')
        await cleanHalfMade(earlier)
      }
      // Recorded before anything runs, so a crash leaves a sandbox ADEA can name.
      input.store.put(record)
      inFlight.add(request.sessionId)
      // The next Sandbox session in this project, with these choices, starts in a sandbox made
      // ahead of it.
      const warmSpec = {
        projectId: request.projectId,
        basePath: primary.canonicalRoot,
        source: record.source,
        kits: request.kits ?? [],
      }
      try {
        request.signal?.throwIfAborted()
        if (access === 'locked_read_only') {
          // Made for this session alone: a warm sandbox was made without the lock's checks.
          const ready = await provision(record, repo.remote, request.kits)
          await proveLocked(ready)
          return contextOf(ready, 'ready')
        }
        const warm = await takeWarm(warmSpec)
        const ready = await provision(record, repo.remote, request.kits, warm)
        void prewarm(warmSpec)
        return contextOf(ready, 'ready')
      } catch (error) {
        // Nothing was done in it yet: remove it rather than leave a half-made sandbox. When the
        // removal cannot be proven (Docker Sandboxes gone too), the `creating` record stays so
        // `reconcile` and the next create of this session remove it later: ADEA never forgets
        // a sandbox it created.
        // `sbx create --clone` adds `refs/sandboxes/<name>/*` and a `sandbox-<name>` remote to
        // the project before it can fail (#336 Q15): they go with the half-made sandbox.
        // A claimed warm sandbox goes by its own name.
        const made = input.store.get(request.sessionId) ?? record
        if (await removeHalfMade(made.name)) {
          await cleanHalfMade(made, true)
          input.store.delete(request.sessionId)
        }
        throw error
      } finally {
        inFlight.delete(request.sessionId)
        released(request.sessionId)
      }
    },

    reconcile,

    warmUp,
    releaseWarm,

    async prewarmProject(request) {
      await prewarmProject(request).catch(() => undefined)
    },

    resume,

    idle,

    noteHead,

    savedEdits(sessionId) {
      const record = input.store.get(sessionId)
      return record?.unsavedSha ? unsavedRef(record.name) : undefined
    },

    storedArchived(sessionId) {
      const record = input.store.get(sessionId)
      return record && record.state !== 'removed' ? record.archived : undefined
    },

    harnessView(sessionId) {
      const record = input.store.get(sessionId)
      if (!record || record.state === 'removed' || !record.guestPath) return undefined
      return {
        guestPath: record.guestPath,
        ...(record.claudeHome ? { claudeHome: record.claudeHome } : {}),
      }
    },

    hasHarness(sessionId, family) {
      const record = input.store.get(sessionId)
      if (!record || record.state === 'removed' || record.kits === undefined) return undefined
      return sandboxHasHarness(record.kits, family)
    },

    storedBranch(sessionId) {
      const record = input.store.get(sessionId)
      return record && record.state !== 'removed' ? record.branch : undefined
    },

    storedContext(sessionId) {
      const record = input.store.get(sessionId)
      if (!record || record.state === 'removed') return undefined
      return contextOf(record, 'unknown')
    },

    async status(context): Promise<SandboxSessionStatus> {
      const record = requireRecord(context)
      const entry = await listed(record.name)
      if (entry === 'unknown') return { state: 'unknown', lostPanes: [] }
      if (entry === 'missing') return { state: 'missing', lostPanes: record.panes }
      if (entry.state !== 'running') {
        const stoppedBy = record.state === 'stopped' ? (record.stoppedBy ?? 'adea') : 'outside'
        return { state: 'stopped', stoppedBy, lostPanes: record.panes, action: 'restart' }
      }
      // A running sandbox keeps its panes' shells: each is its host terminal's own process.
      return { state: 'running', lostPanes: [] }
    },

    restart(context, expectedGeneration) {
      return withLifecycle(context.sessionId, async () => {
        let record = requireRecord(context)
        if (record.generation !== (expectedGeneration ?? context.generation))
          throw new ExecutionError(
            'stale_context',
            'The sandbox changed. Refresh before restarting.'
          )
        if (record.archived)
          throw new ExecutionError('context_unavailable', 'the session is archived')
        if (expectedGeneration !== undefined) {
          const current = await resume(context, true)
          if (current.generation !== expectedGeneration)
            throw new ExecutionError(
              'stale_context',
              'The sandbox changed. Refresh before restarting.'
            )
          if (current.state !== 'stopped')
            throw new ExecutionError(
              'context_unavailable',
              'Only a stopped sandbox can be restarted.'
            )
          record = requireRecord(current)
        }
        record = await removeSessionPorts(record)
        const started = await sbx(['run', '-d', '--name', record.name], 300_000)
        if (started.exitCode !== 0)
          throw failure(classifySbxFailure(outputOf(started)), outputOf(started))
        await awaitSandboxRemote(record)
        // Commits a stop from outside left behind.
        void syncWorktree(record.sessionId)
        // The machine's network policy may have opened a host since: locked again before any use.
        if (sessionAccessOf(record) === 'locked_read_only') {
          try {
            await proveLocked(record)
          } catch (error) {
            await sbx(['stop', record.name], 300_000).catch(() => undefined)
            throw error
          }
        }
        record = save(running(record), { panes: [], generation: record.generation + 1 })
        return resume(contextOf(record, 'unknown'), true)
      })
    },

    stop(context) {
      return withLifecycle(context.sessionId, async () => {
        const record = requireRecord(context)
        if (record.state !== 'running')
          return contextOf(
            await removeSessionPorts(record),
            record.archived ? 'archived' : 'stopped'
          )
        return contextOf(await stopSandbox(record), 'stopped')
      })
    },

    unarchive(context) {
      return withLifecycle(context.sessionId, async () => {
        const record = requireRecord(context)
        if (!record.archived) return resume(contextOf(record, 'unknown'), true)
        return resume(
          contextOf(
            save(record, { archived: false, generation: record.generation + 1 }),
            'unknown'
          ),
          true
        )
      })
    },

    archive(context) {
      return withLifecycle(context.sessionId, async () => {
        let record = requireRecord(context)
        record =
          record.state === 'running' ? await stopSandbox(record) : await removeSessionPorts(record)
        record = save(record, { archived: true, generation: record.generation + 1 })
        return contextOf(record, 'archived')
      })
    },

    remove(context) {
      return afterCurrent(context.sessionId, async () => {
        let record = await removeSessionPorts(requireRecord(context))
        // `sbx stop` drops the `sandbox-<name>` remote and `sbx run -d` restores it (device run,
        // sbx 0.55.0): start a stopped sandbox so its branch can be fetched before it goes.
        if (record.state === 'stopped' && hasOwnClone(record)) {
          const started = await sbx(['run', '-d', '--name', record.name], 300_000)
          if (started.exitCode === 0) {
            await awaitSandboxRemote(record)
            record = save(record, {})
          }
        }
        // The copy of its uncommitted files goes only once a delete saved them itself.
        const wasGone = record.unsavedSha && (await listed(record.name)) === 'missing'
        try {
          await exportWork(record)
          const removed = await sbx(['rm', '--force', record.name], 300_000)
          if (removed.exitCode !== 0 && (await listed(record.name)) !== 'missing')
            throw failure(classifySbxFailure(outputOf(removed)), outputOf(removed))
        } catch (error) {
          // Kept, and stopped as it was before its work was read.
          if (record.state === 'stopped')
            await sbx(['stop', record.name], 300_000).catch(() => undefined)
          throw error
        }
        save(record, { state: 'removed', panes: [], ports: [] })
        seenHeads.delete(record.sessionId)
        // The project's folder may be gone from this computer: its refs went with it.
        await cleanBaseRefs(record).catch(() => undefined)
        if (record.unsavedSha && !wasGone)
          await input
            .git([...QUIET_GIT, 'update-ref', '-d', unsavedRef(record.name)], record.basePath)
            .catch(() => undefined)
        savedAt.delete(record.sessionId)
        input.store.delete(record.sessionId)
      })
    },

    paneLaunch: launchPane,

    async claimPane(context, terminalId, liveTerminalIds, wrapper): Promise<SandboxPaneLaunch> {
      let record = runningRecord(context)
      // One pane per host terminal: its shell lives as long as that terminal does. Panes of
      // terminals that are gone are forgotten.
      const pane = `p-${createHash('sha256').update(terminalId).digest('hex').slice(0, 12)}`
      const live = new Set(liveTerminalIds)
      const kept: Record<string, string> = {}
      for (const [terminal, shown] of Object.entries(record.paneTerminals ?? {}))
        if (live.has(terminal)) kept[terminal] = shown
      kept[terminalId] = pane
      const panes = new Set(Object.values(kept))
      record = save(record, {
        paneTerminals: kept,
        panes: record.panes
          .filter((entry) => panes.has(entry))
          .concat(record.panes.includes(pane) ? [] : [pane]),
      })
      const shell = record.guestShell
      const installed =
        wrapper && (shell === undefined || shell === 'bash')
          ? await installWrapper(record, pane, wrapper)
          : undefined
      return {
        pane,
        wrapped: installed !== undefined,
        ...(shell ? { shell } : {}),
        args: paneArgs(
          record,
          installed ? { ...installed, promptMode: wrapper!.promptMode } : undefined
        ),
      }
    },

    async writeLaunchScript(context, terminalId, line) {
      const record = await runningGuest(context, false)
      const result = await input.sbx(
        [
          'exec',
          '--no-progress',
          '-i',
          record.name,
          'sh',
          '-c',
          [
            'set -e',
            'umask 077',
            'dir="$HOME/.adea/shell/launch"',
            'mkdir -p "$dir"',
            // One never sourced (its terminal went first) goes with a later launch.
            'find "$dir" -type f -mmin +60 -exec rm -f {} + 2>/dev/null || :',
            'file="$dir/$1"',
            '{ printf \'rm -f -- "%s"\\n\' "$file"; cat; } > "$file"',
            // A line cut on the way is never sourced.
            'if [ "$(tail -n +2 "$file" | wc -c)" -ne "$2" ]; then rm -f "$file"; exit 1; fi',
            'printf \'%s\\n\' "$file"',
          ].join('\n'),
          'sh',
          `${createHash('sha256').update(terminalId).digest('hex').slice(0, 24)}.sh`,
          String(Buffer.byteLength(`${line}\n`)),
        ],
        { stdin: `${line}\n`, timeoutMs: 60_000 }
      )
      const path = result.exitCode === 0 ? lastLine(result.stdout) : ''
      if (!path.startsWith('/'))
        throw new ProviderExecutionError(
          'context_unavailable',
          'the sandbox did not take the agent launch line',
          'launch_line_refused'
        )
      return path
    },

    async readiness() {
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      return sandboxCapabilityState(status)
    },

    async lockedReadiness() {
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      return lockedCapability(hostId, status)
    },

    async answers() {
      const result = await input
        .sbx(['ls', '--json'], { timeoutMs: SBX_ANSWER_TIMEOUT_MS })
        .catch(() => undefined)
      return result?.exitCode === 0
    },

    async guestRun(context, script, args = [], timeoutMs): Promise<SbxResult> {
      const record = await runningGuest(context, false)
      return guest(record.name, script, [record.guestPath, ...args], timeoutMs, READ_MAX_OUTPUT)
    },

    saveGuestFile(context, request) {
      return withGuestStep(context.sessionId, async () => {
        refuseLocked(context, 'edit_file')
        if (request.expectedGeneration !== context.generation)
          throw new ExecutionError('stale_context', 'Refresh the sandbox before saving.')
        const record = await runningGuest(context, true)
        return saveGuestFile(
          (script, args, stdin) =>
            input.sbx(
              [
                'exec',
                '--no-progress',
                '-i',
                record.name,
                'sh',
                '-c',
                script,
                'sh',
                record.guestPath,
                ...args,
              ],
              {
                stdin,
                timeoutMs: 10_000,
              }
            ),
          request,
          now().toISOString()
        )
      })
    },

    changeGuestIndex(context, request) {
      return withGuestStep(context.sessionId, async () => {
        refuseLocked(context, 'stage')
        if (request.expectedGeneration !== context.generation)
          throw new ExecutionError(
            'stale_context',
            'Refresh the sandbox before changing its index.'
          )
        const stored = requireRecord(context)
        let allowedCommon = ''
        // A sandbox from before `worktreeSync`: its checkout is a linked worktree in the guest.
        if (stored.source === 'worktree' && !hasOwnClone(stored)) {
          const common = await input.git(
            ['rev-parse', '--path-format=absolute', '--git-common-dir'],
            stored.basePath
          )
          allowedCommon = lastLine(common.stdout)
          if (common.exitCode !== 0 || !allowedCommon.startsWith('/'))
            throw new ExecutionError(
              'context_unavailable',
              'The shared Git directory could not be verified.'
            )
        }
        const record = await runningGuest(context, true)
        const receipt = await changeGuestGitIndex(
          (script, args, stdin) =>
            input.sbx(
              [
                'exec',
                '--no-progress',
                ...(stdin === undefined ? [] : ['-i']),
                record.name,
                'sh',
                '-c',
                script,
                'sh',
                record.guestPath,
                ...args,
              ],
              { stdin, timeoutMs: 60_000 }
            ),
          request,
          allowedCommon
        )
        noteHead(context.sessionId, receipt.headSha)
        return receipt
      })
    },

    listeningPorts(context) {
      return withGuestStep(context.sessionId, async () => {
        const { name } = await runningGuest(routableExecutionContext(context), true)
        const listing = await guest(name, GUEST_PORT_LISTING, [], 5_000)
        if (listing.exitCode !== 0)
          throw new ExecutionError('context_unavailable', 'Could not inspect the sandbox ports.')
        return guestListeningPorts(listing.stdout)
      })
    },

    previewListeners(context) {
      return withPreviewCheck(context.sessionId, async () => {
        const { name } = await runningGuest(context, false)
        const result = await sbx(guestPreviewListArgs(name), 5_000)
        return result.exitCode === 0 ? parseGuestPreviewListeners(result.stdout) : []
      })
    },

    openPreview(context, listener, signal) {
      return withPreviewCheck(context.sessionId, async () => {
        signal.throwIfAborted()
        refuseLocked(context, 'open_port')
        const { name } = await runningGuest(context, false)
        return openGuestPreview(name, listener, signal)
      })
    },

    async publishPort(context, guestPort): Promise<SandboxPort> {
      if (!Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65_535)
        throw new ExecutionError('context_unavailable', 'a port is 1 to 65535')
      return withLifecycle(context.sessionId, async () => {
        refuseLocked(context, 'open_port')
        const record = requireRecord(routableExecutionContext(context))
        if (record.archived)
          throw new ExecutionError('context_unavailable', 'the session is archived')
        await runningGuest(context, true)
        const existing = record.ports.find((port) => port.guestPort === guestPort)
        const hostPort = existing?.hostPort ?? (await freePort())
        if (!existing) {
          const published = await sbx(['port', 'publish', record.name, `${hostPort}:${guestPort}`])
          if (published.exitCode !== 0)
            throw failure(classifySbxFailure(outputOf(published)), outputOf(published))
          const latest = requireRecord(context)
          save(latest, { ports: [...latest.ports, { hostPort, guestPort }] })
        }
        const listing = await guest(record.name, GUEST_PORT_LISTING)
        return {
          hostPort,
          guestPort,
          url: `http://127.0.0.1:${hostPort}`,
          guestBinding:
            listing.exitCode === 0 ? guestBinding(listing.stdout, guestPort) : 'unknown',
        }
      })
    },

    async unpublishPort(context, hostPort): Promise<void> {
      return withLifecycle(context.sessionId, async () => {
        const record = requireRecord(context)
        if (record.generation !== context.generation)
          throw new ExecutionError(
            'stale_context',
            'The session sandbox changed. Refresh the session.'
          )
        const port = record.ports.find((entry) => entry.hostPort === hostPort)
        if (port) await removePort(record, port)
      })
    },

    async workState(context): Promise<SessionWorkState | undefined> {
      const record = requireRecord(context)
      if (!record.guestPath) return undefined
      const result = await readWork(record)
      if (result.exitCode !== 0) return undefined
      const work = parseWorkStatusOutput(result.stdout, false)
      if (!work) return undefined
      const { untrackedPaths: _paths, ...state } = work
      return state
    },

    workBeforeDelete(context) {
      return afterCurrent(context.sessionId, async () => {
        let record = requireRecord(context)
        if (!record.guestPath) return undefined
        // The host worktree of a `worktree` session outlives it: the delete says where it stays.
        const worktree = record.worktreePath
        const stays = worktree && existsSync(worktree) ? { keptAt: worktree } : {}
        // A folder on this computer keeps its files when the sandbox goes.
        if (isHostBacked(record)) return { ...NO_WORK, ...stays }
        const entry = await listed(record.name)
        // Gone already: nothing in it to lose.
        if (entry === 'missing') return { ...NO_WORK, ...stays }
        if (entry === 'unknown') return undefined
        const wasRunning = entry.state === 'running'
        // Exec starts a stopped sandbox; it is stopped again after the read.
        const result = await readWork(record, 300_000)
        const more =
          sessionAccessOf(record) === 'locked_read_only'
            ? { others: 0 }
            : await otherCommits(record).catch(() => undefined)
        // Commits the host worktree has are not lost with the sandbox.
        const kept = (await syncWorktree(record.sessionId)) && (await onSyncedCommit(record))
        if (!wasRunning) {
          record = requireRecord(context)
          await stopSandbox(record).catch(() => undefined)
        }
        if (result.exitCode !== 0) return undefined
        const work = parseWorkStatusOutput(result.stdout, false)
        if (!work || !more) return undefined
        const { untrackedPaths: _paths, ...state } = work
        const commits = (kept ? 0 : work.commits) + more.others
        return { ...state, ...stays, commits, unpushed: commits > 0 }
      })
    },

    async handoff(context): Promise<SandboxHandoff> {
      return exportWork(requireRecord(context))
    },
  }
}
