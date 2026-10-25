// Keep hdiutil's initial filesystem large enough for logical payload bytes,
// including sparse files. Hutch's automatic -srcfolder sizing failed inside
// /Volumes/Adea even though the hosted runner had ample root-volume space.
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MIB = 1024 * 1024

export function stagedTreeSize(path, stat = lstatSync) {
  const metadata = stat(path)
  let logicalBytes = metadata.isFile() ? metadata.size : 0
  let allocatedBytes = metadata.blocks * 512
  let entries = 1
  if (metadata.isDirectory())
    for (const name of readdirSync(path)) {
      const child = stagedTreeSize(join(path, name), stat)
      logicalBytes += child.logicalBytes
      allocatedBytes += child.allocatedBytes
      entries += child.entries
    }
  if (!Number.isSafeInteger(logicalBytes) || !Number.isSafeInteger(allocatedBytes))
    throw new Error('DMG_STAGE_SIZE_UNSAFE')
  return { logicalBytes, allocatedBytes, entries }
}

export function imageCapacityMiB({ logicalBytes, entries }) {
  if (
    !Number.isSafeInteger(logicalBytes) ||
    logicalBytes < 0 ||
    !Number.isSafeInteger(entries) ||
    entries < 1
  )
    throw new Error('DMG_STAGE_SIZE_INVALID')
  // Payload headroom plus directory/allocation metadata. The resulting DMG is
  // compressed ULFO; free initial filesystem capacity is not shipped as payload.
  const bytes = Math.ceil(logicalBytes * 1.25) + entries * 4096 + 32 * MIB
  if (!Number.isSafeInteger(bytes)) throw new Error('DMG_STAGE_SIZE_UNSAFE')
  return Math.max(64, Math.ceil(bytes / MIB))
}

export function runCommand(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`DMG_COMMAND_FAILED:${command}:${result.status}`)
}

export function createDesktopDmg({
  appPath,
  outputPath,
  run = runCommand,
  platform = process.platform,
}) {
  if (platform !== 'darwin') throw new Error('DMG_REQUIRES_MACOS')
  const app = resolve(appPath)
  const output = resolve(outputPath)
  if (!app.endsWith('.app') || !lstatSync(app).isDirectory() || !output.endsWith('-Adea.dmg'))
    throw new Error('DMG_PATH_INVALID')
  const staging = mkdtempSync(join(tmpdir(), 'adea-release-dmg-'))
  try {
    run('/usr/bin/ditto', [app, join(staging, basename(app))])
    symlinkSync('/Applications', join(staging, 'Applications'))
    const size = stagedTreeSize(staging)
    const capacityMiB = imageCapacityMiB(size)
    console.log(JSON.stringify({ event: 'desktop-dmg-capacity', ...size, capacityMiB }))
    run('/bin/df', ['-k', staging, dirname(output)])
    run('/usr/bin/hdiutil', [
      'create',
      '-volname',
      'Adea',
      '-srcfolder',
      staging,
      '-size',
      `${capacityMiB}m`,
      '-ov',
      '-format',
      'ULFO',
      output,
    ])
    run('/usr/bin/hdiutil', ['verify', output])
    return { ...size, capacityMiB, outputPath: output }
  } catch (error) {
    // Inspect mounts before removing our own staging tree. Diagnostic failures
    // cannot turn an image creation failure into a successful release build.
    try {
      run('/usr/bin/hdiutil', ['info'])
    } catch {}
    try {
      run('/bin/df', ['-k'])
    } catch {}
    throw error
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export function runDesktopDmgCli(args, options = {}) {
  if (args.length !== 2)
    throw new Error('usage: create-desktop-dmg.mjs <Adea.app> <output-Adea.dmg>')
  return createDesktopDmg({ appPath: args[0], outputPath: args[1], ...options })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  runDesktopDmgCli(process.argv.slice(2))
