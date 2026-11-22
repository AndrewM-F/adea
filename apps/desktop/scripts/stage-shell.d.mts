export const shellRoot: string
export function stageShellBuildInputs(env?: Record<string, string | undefined>): Promise<void>
export type PiHostBundlePin = { release: string | null; sha256: string | null } | null
export function stagePiHostBundle(options?: {
  pin?: PiHostBundlePin
  directory?: string
  fetchImpl?: (url: string) => Promise<Response>
}): Promise<string | undefined>
export function stageVoiceHelpers(
  env?: Record<string, string | undefined>,
  stage?: (options: Record<string, unknown>) => Promise<unknown>
): Promise<
  { status: 'staged'; record: unknown } | { status: 'unavailable' | 'skipped'; reason: string }
>
export function stageVoicePackageHelper(
  env?: Record<string, string | undefined>,
  run?: (
    command: string,
    args: readonly string[],
    options?: Record<string, unknown>
  ) => { status?: number | null; stderr?: unknown; error?: unknown },
  directory?: string,
  platform?: string
): boolean
