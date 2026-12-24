// The upstream Roam CLI install and macOS app payload layouts. This is not an
// installer or resolver: the caller supplies independently verified release metadata.
import { posix, win32 } from 'node:path'

type RoamReleasePlatform = 'darwin' | 'linux' | 'win32'
type RoamReleaseLayout = 'cli' | 'mac-payload'

/** @public An independently verified staged release, supplied by its packaging owner.
 * mac-payload means a verified Adea-owned staged copy, not a runtime inferred from
 * an independent Roam app installation.
 * The caller supplies the matching vendor build.json as payloadMetadata. */
export type StagedRoamRelease = Readonly<{
  releaseRoot: string
  manifest: unknown
  packageMetadata: unknown
  layout?: RoamReleaseLayout
  payloadMetadata?: unknown
}>

export type RoamReleaseProbe = Readonly<{
  build: string
  sha: string
  node: string
  roam: string
  isolatedPaths: true
}>

type ProbeCommand = (argv: readonly string[]) => Promise<{
  exitCode: number | null
  stdout: string
}>

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid Roam release metadata')
  }
  return value as Record<string, unknown>
}

/** @public Resolve only the Node and CLI shipped by a verified Roam release. */
export function roamReleaseCommand(
  platform: RoamReleasePlatform,
  releaseRoot: string,
  layout: RoamReleaseLayout = 'cli'
): readonly [string, string] {
  const path = platform === 'win32' ? win32 : posix
  if (!path.isAbsolute(releaseRoot)) throw new Error('Roam release root must be absolute')
  const root = path.resolve(releaseRoot)
  if (layout !== 'cli' && (layout !== 'mac-payload' || platform !== 'darwin')) {
    throw new Error('unsupported Roam release layout')
  }
  const nodeBinary = platform === 'win32' ? 'node.exe' : 'node'
  const packageRoot = layout === 'mac-payload' ? path.join(root, 'pi-roam') : root
  return [
    path.join(root, 'node', 'bin', nodeBinary),
    path.join(packageRoot, 'node_modules', '@earendil-works', 'pi-roam', 'dist', 'pi-roam.js'),
  ]
}

/** @public Validate the metadata shared by the build-only staging owner and runtime probe. */
export function roamReleaseIdentity(
  input: Pick<StagedRoamRelease, 'manifest' | 'packageMetadata' | 'layout' | 'payloadMetadata'>
): Omit<RoamReleaseProbe, 'isolatedPaths'> {
  const manifest = object(input.manifest)
  const pkg = object(input.packageMetadata)
  const { build, sha, node } = manifest
  const roam = pkg.version
  if (
    manifest.format !== 2 ||
    typeof build !== 'string' ||
    !/^\d{12}$/.test(build) ||
    typeof sha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    typeof node !== 'string' ||
    !/^v\d+\.\d+\.\d+$/.test(node) ||
    pkg.name !== '@earendil-works/pi-roam' ||
    typeof roam !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(roam)
  ) {
    throw new Error('unsupported Roam release metadata')
  }

  const layout = input.layout ?? 'cli'
  if (layout === 'mac-payload') {
    // The upstream payload assembler writes build.json from the same source
    // checkout as the channel manifest. Refuse an embedded payload from a
    // different release even when its reported package version is unchanged.
    const payload = object(input.payloadMetadata)
    if (payload.commit !== sha || payload.node !== node) {
      throw new Error('Roam app payload identity mismatch')
    }
  } else if (input.payloadMetadata !== undefined) {
    throw new Error('unexpected Roam app payload metadata')
  }

  return { build, sha, node, roam }
}

/** @public Read-only qualification through the actual desktop/Node process boundary. */
export async function probeRoamRelease(
  input: StagedRoamRelease &
    Readonly<{
      platform: RoamReleasePlatform
      instanceRoot: string
    }>,
  run: ProbeCommand
): Promise<RoamReleaseProbe> {
  const path = input.platform === 'win32' ? win32 : posix
  if (!path.isAbsolute(input.releaseRoot) || !path.isAbsolute(input.instanceRoot)) {
    throw new Error('Roam release and instance roots must be absolute')
  }
  const instance = path.resolve(input.instanceRoot)
  const { build, sha, node, roam } = roamReleaseIdentity(input)
  const layout = input.layout ?? 'cli'

  // Use the release's Node, not Bun, PATH, or an independent Durable package.
  const [executable, cli] = roamReleaseCommand(input.platform, input.releaseRoot, layout)
  const query = async (argv: readonly string[]): Promise<string> => {
    const result = await run(argv)
    if (result.exitCode !== 0) throw new Error('Roam release probe failed')
    return result.stdout.trim()
  }

  if ((await query([executable, '--version'])) !== node) {
    throw new Error('Roam release Node version mismatch')
  }
  if ((await query([executable, cli, '--version'])) !== roam) {
    throw new Error('Roam release CLI version mismatch')
  }

  // Upstream paths --json makes no directories and never starts a daemon.
  // Refuse a CLI that resolves the default Pi or any shared plugin roots.
  const paths = object(
    JSON.parse(await query([executable, cli, 'paths', '--dir', instance, '--json']))
  )
  if (
    paths.config !== instance ||
    paths.data !== instance ||
    paths.state !== instance ||
    paths.cache !== path.join(instance, 'cache') ||
    !Array.isArray(paths.plugins) ||
    paths.plugins.length !== 1 ||
    paths.plugins[0] !== path.join(instance, 'plugins') ||
    paths.log !== path.join(instance, 'logs', 'server.log') ||
    paths.sources !== path.join(instance, 'plugin-sources') ||
    paths.copies !== path.join(instance, 'plugin-copies')
  ) {
    throw new Error('Roam CLI did not resolve isolated instance paths')
  }
  return { build, sha, node, roam, isolatedPaths: true }
}
