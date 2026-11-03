// Stages the pinned Herdr Core binary (shell/src/herdr-core/pin.json) for a
// platform target: the release archive is downloaded from the pinned release,
// kept only when its sha256 is the pinned one, and unpacked beside a record of
// the binary's own digest. The shell build copies the directory into the app;
// tests and development runs resolve the same directory.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import { machoCodeDigest } from './macho-code-digest.mjs'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** The Herdr Core release target for a Node platform/arch pair. */
export function coreTarget(platform = process.platform, arch = process.arch) {
  const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[platform]
  const cpu = { arm64: 'aarch64', x64: 'x86_64' }[arch]
  if (!os || !cpu) throw new Error(`Herdr Core has no build for ${platform}/${arch}`)
  return `${os}-${cpu}`
}

/**
 * A temporary directory base short enough for Core's unix sockets (about 100 bytes on macOS, where
 * the default $TMPDIR alone is nearly that long).
 */
export function socketSafeTempBase() {
  return process.platform === 'darwin' && existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
}

/** sha256 of every staged file but the binary and the record, keyed by `/`-separated relative path. */
export function stagedCompanionDigests(directory, binaryName) {
  const found = {}
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) {
        const name = relative(directory, path).split(sep).join('/')
        if (name !== binaryName && name !== 'herdr-core.json')
          found[name] = digest(readFileSync(path))
      }
    }
  }
  walk(directory)
  return Object.fromEntries(Object.entries(found).toSorted(([a], [b]) => a.localeCompare(b)))
}

export function coreBinaryName(target) {
  return target.startsWith('windows') ? 'herdr-core.exe' : 'herdr-core'
}

/**
 * Stages the pinned core for `target` into `directory` and returns the binary's path.
 * A directory already holding the pinned version's binary (digest recorded at staging) is reused.
 */
export async function stageHerdrCore({ pin, target = coreTarget(), directory, fetchImpl = fetch }) {
  const archiveDigest = pin.targets[target]
  if (!/^\d+\.\d+\.\d+$/.test(pin.version) || !/^[0-9a-f]{64}$/.test(archiveDigest ?? ''))
    throw new Error(`The Herdr Core pin is malformed for ${target}`)
  const binary = join(directory, coreBinaryName(target))
  const record = join(directory, 'herdr-core.json')
  if (existsSync(binary) && existsSync(record)) {
    const staged = JSON.parse(readFileSync(record, 'utf8'))
    if (
      staged.version === pin.version &&
      staged.target === target &&
      staged.archiveSha256 === archiveDigest &&
      digest(readFileSync(binary)) === staged.binarySha256 &&
      JSON.stringify(staged.files) ===
        JSON.stringify(stagedCompanionDigests(directory, coreBinaryName(target)))
    )
      return binary
  }
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  const extension = target.startsWith('windows') ? 'zip' : 'tar.gz'
  const response = await fetchImpl(
    `${pin.releases}/${pin.version}/herdr-core-${target}.${extension}`
  )
  if (!response.ok) throw new Error(`The Herdr Core download failed: ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (digest(archive) !== archiveDigest)
    throw new Error(`Herdr Core ${pin.version} (${target}) does not match its pinned sha256`)
  const scratch = mkdtempSync(join(tmpdir(), 'adea-herdr-core-'))
  try {
    const archivePath = join(scratch, `core.${extension}`)
    writeFileSync(archivePath, archive)
    // bsdtar (macOS, Windows) reads both formats; GNU tar (Linux) cannot read the Windows zip, so a
    // zip falls back to unzip. Output is quiet unless every unpacker fails.
    const unpackers =
      extension === 'zip'
        ? [
            ['tar', ['-xf', archivePath, '-C', directory]],
            ['unzip', ['-q', '-o', archivePath, '-d', directory]],
          ]
        : [['tar', ['-xf', archivePath, '-C', directory]]]
    const unpacked = unpackers.some(
      ([command, args]) => spawnSync(command, args, { stdio: 'ignore' }).status === 0
    )
    if (!unpacked) throw new Error('Unpacking the Herdr Core archive failed')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  if (!existsSync(binary))
    throw new Error(`The Herdr Core archive has no ${coreBinaryName(target)}`)
  chmodSync(binary, 0o755)
  writeFileSync(
    record,
    `${JSON.stringify(
      {
        version: pin.version,
        target,
        archiveSha256: archiveDigest,
        binarySha256: digest(readFileSync(binary)),
        // macOS: the app build signs the shipped copy again, so its file digest differs from the
        // one above. This digest leaves the signature out and is what the shipped copy must match.
        ...(target.startsWith('macos')
          ? { machoCodeSha256: machoCodeDigest(readFileSync(binary)) }
          : {}),
        // Files that ship beside the binary and run with it (the Windows console host).
        files: stagedCompanionDigests(directory, coreBinaryName(target)),
      },
      null,
      2
    )}\n`
  )
  return binary
}

export function readCorePin(shellRoot) {
  return JSON.parse(readFileSync(join(shellRoot, 'src', 'herdr-core', 'pin.json'), 'utf8'))
}
