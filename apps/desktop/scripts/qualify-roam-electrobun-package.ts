// A real Electrobun dev bundle in the protected qualification owner's private
// checkout only. Builds the normal product inputs and postBuild hook, adding one
// verified resource to an isolated app identifier. Never installs, launches,
// signs for distribution, publishes, or changes the ordinary product config.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ROAM_COMPANION_FILES,
  verifyPackagedRoamRelease,
  type RoamPackageTrust,
} from '../shell/src/pi-device/roam-packaged-release.ts'
import { qualifyRoamStaging } from './qualify-roam-staging.ts'

const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
const appName = 'AdeaRoamQualification'
const appId = 'dev.adea.desktop.roam-qualification'
const shellName = 'apps/desktop/shell'
const resourcePath = 'Contents/Resources/app/roam-runtime'

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function regular(path: string): string {
  const stat = lstatSync(path)
  requireValue(stat.isFile() && stat.nlink === 1, 'Expected unlinked regular build input')
  return readFileSync(path, 'utf8')
}

function ownedDirectory(path: string): string {
  const stat = lstatSync(path)
  requireValue(
    isAbsolute(path) &&
      stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o7777) === 0o700,
    'Electrobun qualification requires a private, caller-owned scratch directory'
  )
  return realpathSync(path)
}

/** Verify the exact known dev-bundle path, never search or launch an application. */
export function qualificationBundleIdentity(plistId: string, metadata: unknown): void {
  requireValue(
    plistId === appId || plistId === `${appId}-dev`,
    'Electrobun qualification bundle has an unexpected app identity'
  )
  requireValue(
    metadata !== null && typeof metadata === 'object',
    'Missing Electrobun build metadata'
  )
  const record = metadata as Record<string, unknown>
  requireValue(
    record.mainProcess === 'bun' && record.electrobunVersion === '2.0.5',
    'Electrobun qualification bundle must use the pinned Bun desktop build'
  )
}

/** @public Repoint just the checked-in overlay's one import to the preserved production config. */
export function qualificationConfigText(overlay: string): string {
  const anchor = "'./electrobun.config'"
  requireValue(
    overlay.split(anchor).length === 2,
    'Electrobun qualification overlay anchor changed'
  )
  return overlay.replace(anchor, "'./electrobun.roam-base.config'")
}

// The protected owner has already qualified the vendor tree. The companion
// enters only from a separately reviewed exact plugin Git object, never an
// arbitrary directory or a receipt supplied beside an executable.
async function stageTrustedRoamPackage(options: {
  work: string
  shell: string
  vendor: Awaited<ReturnType<typeof qualifyRoamStaging>>
  manifest: string
  receipt: string
  inventory: string
  pluginSha: string
}): Promise<RoamPackageTrust> {
  const { work, shell, vendor, manifest, receipt, inventory, pluginSha } = options
  const plugin = join(work, 'plugins')
  requireValue(
    /^[a-f0-9]{40}$/.test(pluginSha) && realpathSync(plugin) === plugin,
    'Invalid reviewed companion checkout'
  )
  const git = (args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-C', plugin, ...args], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: join(work, 'home') },
      maxBuffer: 1024 * 1024,
    })
    requireValue(result.status === 0, 'Companion Git object check failed')
    return result.stdout
  }
  requireValue(
    git(['rev-parse', 'HEAD']).toString('utf8').trim() === pluginSha &&
      git(['status', '--porcelain']).length === 0,
    'Companion packaging requires its exact clean reviewed checkout'
  )
  const resources = join(shell, 'build')
  const runtime = join(resources, 'roam-runtime')
  const companion = join(runtime, 'pi-roam', 'adea-session-reader')
  const metadata = join(resources, 'roam-package')
  await vendor.verifyCopy(runtime)
  mkdirSync(companion, { mode: 0o755 })
  chmodSync(companion, 0o755)
  const hashes = ROAM_COMPANION_FILES.map((name) => {
    const path = `examples/roam-session-reader/${name}`
    const source = join(plugin, path)
    const stat = lstatSync(source)
    requireValue(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.size > 0 &&
        stat.size <= 256 * 1024 &&
        realpathSync(source) === source,
      'Companion source must be a bounded regular Git file'
    )
    const bytes = git(['show', `${pluginSha}:${path}`])
    requireValue(
      bytes.equals(readFileSync(source)),
      'Companion source differs from reviewed Git object'
    )
    const destination = join(companion, name)
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o644 })
    chmodSync(destination, 0o644)
    return [name, createHash('sha256').update(bytes).digest('hex')] as const
  })
  mkdirSync(metadata, { mode: 0o755 })
  const metadataInputs = [
    [manifest, 'manifest.json'],
    [receipt, 'receipt.json'],
    [inventory, 'inventory.json'],
  ] as const
  for (const [source, name] of metadataInputs) {
    copyFileSync(source, join(metadata, name), constants.COPYFILE_EXCL)
  }
  const trust: RoamPackageTrust = {
    receiptSha256: vendor.summary.receiptSha256,
    companion: {
      sourceSha: pluginSha,
      files: Object.fromEntries(hashes) as RoamPackageTrust['companion']['files'],
    },
  }
  await verifyPackagedRoamRelease(resources, trust)
  // Embed the independently obtained trust in the compiled product, not a
  // mutable metadata file that can authorize itself. The default checked-in
  // trust source is never changed outside this disposable checkout.
  const anchorPath = join(shell, 'src', 'pi-device', 'roam-package-trust.ts')
  const original = regular(anchorPath)
  const anchor = '  return undefined'
  requireValue(original.split(anchor).length === 2, 'Roam package trust source anchor changed')
  writeFileSync(anchorPath, original.replace(anchor, `  return ${JSON.stringify(trust)}`))
  return trust
}

async function main(argv: readonly string[]): Promise<void> {
  requireValue(
    process.platform === 'darwin' && process.arch === 'arm64',
    'Native macOS arm64 required'
  )
  requireValue(
    argv.length === 10 || argv.length === 11,
    'Expected receipt arguments, pinned Bun/cmake paths and optional reviewed Plugin SHA'
  )
  const [runtime, manifest, receipt, inventory, , adeaSha, , parent, bun, cmake, pluginSha] = argv
  requireValue(
    runtime && manifest && receipt && inventory && parent && adeaSha && bun && cmake,
    'Missing qualification checkout or build tool'
  )
  const stageParent = ownedDirectory(parent)
  const work = ownedDirectory(dirname(stageParent))
  requireValue(
    dirname(work) === realpathSync('/tmp') &&
      /^arp\.[A-Za-z0-9]{8}$/.test(basename(work)) &&
      root === join(work, 'adea') &&
      stageParent === join(work, 'staging') &&
      realpathSync(runtime) === join(work, 'source', 'apps', 'roam-mac', 'build', 'runtime') &&
      realpathSync(manifest) === join(work, 'channel', 'manifest.json') &&
      realpathSync(receipt) === join(work, 'mac-payload-stage-receipt.json') &&
      realpathSync(inventory) === join(work, 'mac-payload-stage-inventory.json'),
    'Electrobun qualification refuses a non-disposable source checkout'
  )
  const git = (args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-C', root, ...args], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: join(work, 'home') },
      encoding: 'utf8',
    })
    requireValue(result.status === 0, 'Electrobun qualification checkout check failed')
    return result.stdout.trim()
  }
  requireValue(
    git(['rev-parse', 'HEAD']) === adeaSha && git(['status', '--porcelain']) === '',
    'Electrobun qualification requires the exact clean reviewed checkout'
  )
  const selected = await qualifyRoamStaging(argv.slice(0, 8))
  requireValue(isAbsolute(bun) && isAbsolute(cmake), 'Explicit build tool paths required')
  const bunPath = realpathSync(bun)
  const cmakePath = realpathSync(cmake)
  const nodePath = realpathSync(process.execPath)
  const home = join(work, 'electrobun-home')
  const temporary = join(work, 'electrobun-tmp')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(temporary, { mode: 0o700 })
  // Only this process and its build children use the ordinary build umask; the
  // caller's outer scratch directory remains private. No machine setting changes.
  process.umask(0o022)
  const env = {
    HOME: home,
    TMPDIR: temporary,
    XDG_RUNTIME_DIR: temporary,
    HUTCH_HOME: join(home, 'hutch'),
    BUN_INSTALL_CACHE_DIR: join(home, 'bun-cache'),
    PATH: [
      dirname(bunPath),
      dirname(nodePath),
      dirname(cmakePath),
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
    CI: '1',
  }
  const version = spawnSync(bunPath, ['--version'], { env, encoding: 'utf8' })
  requireValue(
    version.status === 0 && version.stdout.trim() === '1.5.0',
    'Build requires reviewed Bun 1.5.0'
  )
  const run = (command: string, args: string[], cwd: string) => {
    const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', 2, 2] })
    requireValue(result.status === 0, `Electrobun qualification build step failed: ${args[0]}`)
  }
  const desktop = join(root, 'apps', 'desktop')
  const shell = join(root, shellName)
  requireValue(
    realpathSync(shell) === shell,
    'Qualification shell must not contain symlink ancestors'
  )
  run(bunPath, ['install', '--frozen-lockfile'], root)
  run(bunPath, ['install', '--frozen-lockfile'], shell)
  run(bunPath, ['--no-env-file', 'scripts/client.ts'], desktop)
  run(
    bunPath,
    [
      '--no-env-file',
      '-e',
      "import {stageShellBuildInputs} from './scripts/desktop/stage-shell.ts'; await stageShellBuildInputs()",
    ],
    root
  )
  run(nodePath, [join(root, 'scripts/release/verify-release-toolchain.ts')], shell)
  const destination = join(shell, 'build', 'roam-runtime')
  requireValue(
    realpathSync(dirname(destination)) === dirname(destination),
    'Qualification build inputs contain symlink ancestors'
  )
  requireValue(
    !lstatSync(destination, { throwIfNoEntry: false }),
    'Qualification copy input already exists'
  )
  renameSync(selected.release.releaseRoot, destination)
  let trust: RoamPackageTrust | undefined
  if (pluginSha) {
    trust = await stageTrustedRoamPackage({
      work,
      shell,
      vendor: selected,
      manifest,
      receipt,
      inventory,
      pluginSha,
    })
  } else {
    await selected.verifyCopy(destination)
  }

  // Preserve the exact production configuration bytes. Electrobun 2.0.5 loads its
  // fixed filename; replace only in this disposable, reviewed source checkout.
  const original = join(shell, 'electrobun.config.ts')
  const overlay = regular(join(shell, 'roam-qualification-electrobun.config.ts'))
  regular(original)
  copyFileSync(original, join(shell, 'electrobun.roam-base.config.ts'), constants.COPYFILE_EXCL)
  writeFileSync(original, qualificationConfigText(overlay))
  const electrobun = join(shell, 'node_modules', '.bin', 'electrobun')
  run(electrobun, ['build', '--env=dev'], shell)

  // Only the isolated bundle's known resource path is accepted. The ordinary
  // desktop entry is compiled, but neither it nor a vendor executable is run.
  const bundle = join(shell, 'build', 'dev-macos-arm64', `${appName}-dev.app`)
  requireValue(realpathSync(bundle) === bundle, 'Qualification bundle must be a real directory')
  const plist = join(bundle, 'Contents', 'Info.plist')
  const identifier = spawnSync(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist],
    { env, encoding: 'utf8' }
  )
  requireValue(identifier.status === 0, 'Unable to read qualification app identity')
  const metadata = JSON.parse(regular(join(bundle, 'Contents', 'Resources', 'build.json')))
  qualificationBundleIdentity(identifier.stdout.trim(), metadata)
  const mainProcess = regular(join(bundle, 'Contents', 'Resources', 'app', 'bun', 'index.js'))
  requireValue(
    mainProcess.length > 0,
    'Electrobun qualification bundle is missing the product main process'
  )
  const payload = join(bundle, resourcePath)
  requireValue(
    realpathSync(payload) === payload,
    'Qualification bundle resource path must not contain symlinks'
  )
  if (trust) {
    await verifyPackagedRoamRelease(dirname(payload), trust)
    const { companion, receiptSha256 } = trust
    const values = [receiptSha256, companion.sourceSha, ...Object.values(companion.files)]
    requireValue(
      values.every((value) => mainProcess.includes(value)),
      'The compiled shell did not retain its independent Roam package trust anchor'
    )
  } else {
    await selected.verifyCopy(payload)
  }
  requireValue(
    !existsSync(join(shell, 'artifacts')) || readdirSync(join(shell, 'artifacts')).length === 0,
    'Unexpected distribution artifacts in a dev-only qualification build'
  )
  console.log(
    JSON.stringify({
      ...selected.summary,
      qualifiedBundle: true,
      packageResourcePath: `${appName}-dev.app/${resourcePath}`,
      appIdentifier: identifier.stdout.trim(),
      electrobunVersion: '2.0.5',
      mainProcess: 'bun',
      ...(trust
        ? {
            trustedPackage: true,
            companionSourceSha: trust.companion.sourceSha,
            companionFiles: trust.companion.files,
            compiledTrust: true,
          }
        : {}),
    })
  )
}

if (import.meta.main) await main(process.argv.slice(2))
