// A real Electrobun dev bundle in the protected qualification owner's private
// checkout only. Builds the normal product inputs and postBuild hook, adding one
// verified resource to an isolated app identifier. Never installs, launches,
// signs for distribution, publishes, or changes the ordinary product config.
import { spawnSync } from 'node:child_process'
import {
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

async function main(argv: readonly string[]): Promise<void> {
  requireValue(
    process.platform === 'darwin' && process.arch === 'arm64',
    'Native macOS arm64 required'
  )
  requireValue(
    argv.length === 10,
    'Expected receipt arguments followed by pinned Bun and cmake paths'
  )
  const [runtime, manifest, receipt, inventory, , adeaSha, , parent, bun, cmake] = argv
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
    version.status === 0 && version.stdout.trim() === '1.4.5',
    'Build requires reviewed Bun 1.4.5'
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
  await selected.verifyCopy(destination)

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
  requireValue(
    regular(join(bundle, 'Contents', 'Resources', 'app', 'bun', 'index.js')).length > 0,
    'Electrobun qualification bundle is missing the product main process'
  )
  const payload = join(bundle, resourcePath)
  requireValue(
    realpathSync(payload) === payload,
    'Qualification bundle resource path must not contain symlinks'
  )
  await selected.verifyCopy(payload)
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
    })
  )
}

if (import.meta.main) await main(process.argv.slice(2))
