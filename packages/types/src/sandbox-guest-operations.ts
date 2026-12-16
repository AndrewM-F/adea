// The synchronous guest allowlist has no reply decoder dependencies.
export const SANDBOX_FILE_WINDOW_MAX_BYTES = 96 * 1024
export const SANDBOX_FILE_SAVE_MAX_BYTES = 32 * 1024
export const SANDBOX_GUEST_OPERATIONS = [
  'dev.files.list',
  'dev.files.stat',
  'dev.files.read',
  'dev.files.search',
  'dev.files.find',
  'dev.git.status',
  'dev.git.diff',
  'dev.git.history',
] as const
export type SandboxGuestOperation = (typeof SANDBOX_GUEST_OPERATIONS)[number]

export function isSandboxGuestOperation(value: unknown): value is SandboxGuestOperation {
  return (SANDBOX_GUEST_OPERATIONS as readonly unknown[]).includes(value)
}

export type SandboxGitIndexInput = Readonly<{
  worktreeId: string
  expectedIndexSha: string
  expectedHeadSha: string
  expectedHeadRef: string
}> &
  Readonly<
    | { action: 'stage' | 'unstage'; paths: readonly string[] }
    | { action: 'commit'; message: string }
  >
