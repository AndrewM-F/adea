export function probeManagedPiVersion(executable: string): Promise<string>
export function managedPiFileManifest(
  root: string,
  options?: { windows?: boolean }
): Promise<string>
export function verifyManagedPiTree(
  root: string,
  manifestSha256: string,
  options?: { windows?: boolean }
): Promise<boolean>
export function stageManagedPi(options: {
  archive: string
  sha256: string
  version: string
  destination: string
  probeVersion?: (executable: string) => Promise<string>
  manifestSha256?: string
  format?: 'tar.gz' | 'zip'
}): Promise<{ version: string; sha256: string; files: number; expandedBytes: number }>
