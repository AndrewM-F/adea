export function cliArtifactName(version: string, platform?: string, arch?: string): string
export function cliLauncher(platform?: string): string
export function buildCliArtifact(options?: {
  outDir?: string
  env?: Record<string, string | undefined>
  runtime?: string
  platform?: string
  arch?: string
  stagePiHost?: (options: { directory: string }) => Promise<string | undefined>
}): Promise<string>
