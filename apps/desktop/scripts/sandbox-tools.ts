// Stages the pinned sandbox tools (shell/src/app-packages/sandbox-tools-pin.json) for a Linux
// build: static bwrap, socat and rg, which the OS sandbox around downloaded apps' background
// processes needs. The archive is downloaded from the pinned release, kept only when its sha256 is
// the pinned one and every binary matches the archive's own SHA256SUMS, and unpacked beside a
// record of each binary's digest. The shell build copies the directory into the app. Other
// platforms, and a pin with no release yet, stage an empty directory: the app then uses the
// system's tools, or runs those processes not at all when they are missing.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The checked-in pin: where the archives live and each Linux target's archive digest. */
export type SandboxToolsPin = {
  version?: string | null | undefined
  releases?: string | null | undefined
  targets?: Readonly<Record<string, string>> | undefined
}

export const SANDBOX_TOOL_NAMES = ['bwrap', 'socat', 'rg'] as const
export const SANDBOX_TOOLS_RECORD = 'sandbox-tools.json'

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export type StageSandboxToolsOptions = {
  pin: SandboxToolsPin
  /** A Herdr Core style target, such as `linux-x86_64`. */
  target: string
  directory: string
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
  /** Builds read the archives from a private package registry with this token, when one is set. */
  env?: Readonly<Record<string, string | undefined>>
}

/** The archive's name for a pin version and target. */
export function sandboxToolsArchive(version: string, target: string): string {
  return `adea-sandbox-tools-${version}-${target}.tar.gz`
}

/**
 * Stages the pinned tools for `target` into `directory` and returns the directory, or undefined
 * when nothing ships for the target. A directory already holding the pinned archive's binaries
 * (digests recorded at staging) is reused.
 */
export async function stageSandboxTools({
  pin,
  target,
  directory,
  fetchImpl = fetch,
  env = process.env,
}: StageSandboxToolsOptions): Promise<string | undefined> {
  const archiveDigest = pin.targets?.[target]
  if (!target.startsWith('linux-') || !pin.version || !pin.releases || !archiveDigest) {
    rmSync(directory, { recursive: true, force: true })
    mkdirSync(directory, { recursive: true })
    return undefined
  }
  if (!/^\d+\.\d+\.\d+$/.test(pin.version) || !/^[0-9a-f]{64}$/.test(archiveDigest))
    throw new Error(`The sandbox tools pin is malformed for ${target}`)
  const record = join(directory, SANDBOX_TOOLS_RECORD)
  if (existsSync(record)) {
    try {
      const staged = JSON.parse(readFileSync(record, 'utf8')) as {
        version?: string
        target?: string
        archiveSha256?: string
        files?: Record<string, string>
      }
      if (
        staged.version === pin.version &&
        staged.target === target &&
        staged.archiveSha256 === archiveDigest &&
        SANDBOX_TOOL_NAMES.every((name) => {
          const path = join(directory, name)
          return existsSync(path) && digest(readFileSync(path)) === staged.files?.[name]
        })
      )
        return directory
    } catch {
      // Restaged below.
    }
  }
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  const headers: Record<string, string> = env.ADEA_SANDBOX_TOOLS_TOKEN
    ? { 'PRIVATE-TOKEN': env.ADEA_SANDBOX_TOOLS_TOKEN }
    : env.CI_JOB_TOKEN
      ? { 'JOB-TOKEN': env.CI_JOB_TOKEN }
      : {}
  const response = await fetchImpl(
    `${pin.releases}/${pin.version}/${sandboxToolsArchive(pin.version, target)}`,
    { headers }
  )
  if (!response.ok) throw new Error(`The sandbox tools download failed: ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (digest(archive) !== archiveDigest)
    throw new Error(`Sandbox tools ${pin.version} (${target}) do not match their pinned sha256`)
  const scratch = mkdtempSync(join(tmpdir(), 'adea-sandbox-tools-'))
  try {
    const archivePath = join(scratch, 'tools.tar.gz')
    writeFileSync(archivePath, archive)
    const unpacked = spawnSync('tar', ['-xzf', archivePath, '-C', directory], { stdio: 'ignore' })
    if (unpacked.status !== 0) throw new Error('Unpacking the sandbox tools archive failed')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  // The archive's own list must name each binary with the digest it has.
  const sums = new Map<string, string>()
  const sumsPath = join(directory, 'SHA256SUMS')
  if (existsSync(sumsPath))
    for (const line of readFileSync(sumsPath, 'utf8').split('\n')) {
      const match = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(line.trim())
      if (match) sums.set(match[2]!, match[1]!)
    }
  const files: Record<string, string> = {}
  for (const name of SANDBOX_TOOL_NAMES) {
    const path = join(directory, name)
    if (!existsSync(path)) throw new Error(`The sandbox tools archive has no ${name}`)
    const fileDigest = digest(readFileSync(path))
    if (sums.get(name) !== fileDigest)
      throw new Error(`The sandbox tool ${name} does not match the archive's SHA256SUMS`)
    chmodSync(path, 0o755)
    files[name] = fileDigest
  }
  writeFileSync(
    record,
    `${JSON.stringify({ version: pin.version, target, archiveSha256: archiveDigest, files }, null, 2)}\n`
  )
  return directory
}

export function readSandboxToolsPin(shellRoot: string): SandboxToolsPin {
  return JSON.parse(
    readFileSync(join(shellRoot, 'src', 'app-packages', 'sandbox-tools-pin.json'), 'utf8')
  ) as SandboxToolsPin
}
