/*
 * The Sandbox settings (Settings › Machines › Execution): how a sandbox gets the project's code
 * and which agent kits it carries. Workspace preferences read these at startup, so this module has
 * no reply decoder dependencies: the Dev Runtime contract stays in the lazy Dev chunks
 * (scripts/build/client-bundle-budgets.ts, "runtime decoder contract lazy").
 * `@adea-ai/types/sandbox-session` re-exports all of it.
 */
/**
 * How a sandbox gets the project's code (Settings › Machines › Execution › Sandbox code), the ways Docker
 * Sandboxes offers:
 * - `clone`: a private clone of the main checkout inside the sandbox; the project folder is
 *   mounted read-only and never changes (`sbx create --clone`). The default.
 * - `folder`: the project folder itself, mounted read-write: edits land in it at once.
 * - `worktree`: a new git worktree on this computer for the session, mounted read-write, with the
 *   repository's git folder beside it so git works in the sandbox.
 * - `forge`: no mount at all; the sandbox clones the project from its forge over https.
 */
export const SANDBOX_SOURCES = ['clone', 'folder', 'worktree', 'forge'] as const
export type SandboxSource = (typeof SANDBOX_SOURCES)[number]

export function isSandboxSource(value: unknown): value is SandboxSource {
  return typeof value === 'string' && (SANDBOX_SOURCES as readonly string[]).includes(value)
}

/**
 * The harnesses a sandbox can have (Settings › Machines › Execution › Sandbox agents): each is
 * Docker's own prebuilt agent kit for a `shell` sandbox (`sbx create --kit`), which carries the
 * agent, its network policy and its sign-in through the sandbox proxy. `services` are the sign-ins
 * the kit claims; two kits may not claim the same one in one sandbox.
 */
export const SANDBOX_HARNESSES = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    kit: 'docker.io/sbx/claude-mixin:latest',
    services: ['anthropic'],
  },
  { id: 'codex', name: 'Codex', kit: 'docker.io/sbx/codex-mixin:latest', services: ['openai'] },
  { id: 'pi', name: 'Pi', kit: 'docker.io/sbx/pi-mixin:latest', services: ['anthropic'] },
  { id: 'opencode', name: 'OpenCode', kit: 'docker.io/sbx/opencode-mixin:latest', services: [] },
  { id: 'copilot', name: 'Copilot CLI', kit: 'docker.io/sbx/copilot-mixin:latest', services: [] },
  { id: 'cursor', name: 'Cursor CLI', kit: 'docker.io/sbx/cursor-mixin:latest', services: [] },
  { id: 'droid', name: 'Droid', kit: 'docker.io/sbx/droid-mixin:latest', services: [] },
  { id: 'kiro', name: 'Kiro CLI', kit: 'docker.io/sbx/kiro-mixin:latest', services: [] },
] as const satisfies readonly Readonly<{
  id: string
  name: string
  kit: string
  services: readonly string[]
}>[]

export type SandboxHarnessId = (typeof SANDBOX_HARNESSES)[number]['id']

/**
 * The kits a sandbox gets for the chosen harnesses, in the order they are listed. A harness whose
 * sign-in another chosen kit already claims is left out (`left`), the earlier one kept: Docker
 * refuses a sandbox where two kits claim one credential.
 */
export function sandboxKitsFor(chosen: readonly string[]): Readonly<{
  kits: readonly string[]
  left: readonly SandboxHarnessId[]
}> {
  const claimed = new Set<string>()
  const kits: string[] = []
  const left: SandboxHarnessId[] = []
  for (const harness of SANDBOX_HARNESSES) {
    if (!chosen.includes(harness.id)) continue
    if (harness.services.some((service) => claimed.has(service))) {
      left.push(harness.id)
      continue
    }
    for (const service of harness.services) claimed.add(service)
    kits.push(harness.kit)
  }
  return { kits, left }
}

/** Claude Code and Codex until the person picks. */
export const DEFAULT_SANDBOX_HARNESSES: readonly SandboxHarnessId[] = Object.freeze([
  'claude-code',
  'codex',
])

export function isSandboxHarnessId(value: unknown): value is SandboxHarnessId {
  return SANDBOX_HARNESSES.some((harness) => harness.id === value)
}
