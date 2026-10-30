export const shellRoot: string
export function stageShellBuildInputs(env?: Record<string, string | undefined>): Promise<void>
export type PiHostBundlePin = { release: string | null; sha256: string | null } | null
export function stagePiHostBundle(options?: {
  pin?: PiHostBundlePin
  directory?: string
  fetchImpl?: (url: string) => Promise<Response>
}): Promise<string | undefined>
