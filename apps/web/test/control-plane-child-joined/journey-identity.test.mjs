// Opt-in negative control for the package identity gate (#1173): the journey suites refuse to run
// unless the SDK/contracts installed from Adea's lockfile are byte-identical to the ones the
// pinned CP revision builds. This file proves the gate fails when it should: it copies the real
// installed packages into a throwaway tree, tampers with the copy, and requires the same gate to
// refuse. Nothing in the real install is touched. Needs the same inputs as the journey suites
// (CP checkout at the pin and PI_FACTORY_MANIFEST) but no database.
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, test } from 'bun:test'
import { verifyInstalledPackages } from './installed-packages.mjs'
import { installedLeadSdkPort } from '../../src/server/lead-turn-sdk-port.ts'

const manifestPath = process.env.PI_FACTORY_MANIFEST
if (!manifestPath) throw new Error('VERIFIED_CANDIDATE_MANIFEST_REQUIRED')
const registryArchiveDirectory = process.env.PI_FACTORY_REGISTRY_ARCHIVES
if (!registryArchiveDirectory) throw new Error('VERIFIED_REGISTRY_ARCHIVES_REQUIRED')
const cpRoot = process.env.ADEA_CONTROL_PLANE_SOURCE
if (!cpRoot) throw new Error('ADEA_CONTROL_PLANE_SOURCE_REQUIRED')
const pinFile = process.env.PI_FACTORY_SOURCE_PIN ?? 'source.json'
if (!/^source[a-z-]*\.json$/.test(pinFile)) throw new Error('INVALID_SOURCE_PIN_FILE')
const pin = JSON.parse(readFileSync(new URL(`./${pinFile}`, import.meta.url), 'utf8'))

const expectedRegistryPackages = pin.registryPackages ?? {
  '@adea-ai/contracts': '1.23.1',
  '@adea-ai/runtime-sdk': '1.17.2',
  '@adea-ai/sdk': '1.22.1',
}

const webManifestUrl = new URL('../../package.json', import.meta.url)
const webRequire = createRequire(webManifestUrl)
const packageRoot = (entry) => resolve(dirname(realpathSync(entry)), '..')
const sdkRoot = packageRoot(webRequire.resolve('@adea-ai/sdk'))
const sources = {
  '@adea-ai/sdk': sdkRoot,
  '@adea-ai/contracts': packageRoot(webRequire.resolve('@adea-ai/contracts')),
  '@adea-ai/runtime-sdk': packageRoot(createRequire(sdkRoot).resolve('@adea-ai/runtime-sdk')),
}
const declaredPackages = Object.fromEntries(
  Object.entries(sources).map(([name, root]) => [
    name,
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')),
  ])
)
const zodRoot = dirname(
  realpathSync(createRequire(webRequire.resolve('@adea-ai/contracts')).resolve('zod/package.json'))
)
const directories = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A throwaway copy of the installed package layout, resolvable the way the gate resolves it. */
function copyInstall(manifestChanges = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'journey-identity-'))
  directories.push(directory)
  const entryDirectories = {}
  const copies = {}
  for (const [name, real] of Object.entries(sources)) {
    const declared = declaredPackages[name]
    const encoded = name.replaceAll('/', '+')
    const entry = join(directory, 'node_modules', '.bun', `${encoded}@${declared.version}`)
    const target = join(entry, 'node_modules', name)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(real, target, { recursive: true })
    copies[name] = target
    entryDirectories[name] = entry
  }

  // Preserve Bun's sibling dependency graph without putting dependency links inside package payloads.
  const bindSibling = (fromName, toName) => {
    const destination = join(entryDirectories[fromName], 'node_modules', toName)
    mkdirSync(dirname(destination), { recursive: true })
    symlinkSync(copies[toName], destination, 'dir')
  }
  bindSibling('@adea-ai/sdk', '@adea-ai/runtime-sdk')
  bindSibling('@adea-ai/sdk', '@adea-ai/contracts')
  bindSibling('@adea-ai/runtime-sdk', '@adea-ai/contracts')
  for (const name of Object.keys(sources)) {
    const destination = join(entryDirectories[name], 'node_modules', 'zod')
    symlinkSync(zodRoot, destination, 'dir')
  }

  // The copied web consumer resolves its own direct dependencies from the same verified roots.
  for (const name of ['@adea-ai/sdk', '@adea-ai/contracts']) {
    mkdirSync(join(directory, 'node_modules', '@adea-ai'), { recursive: true })
    symlinkSync(
      relative(join(directory, 'node_modules', '@adea-ai'), copies[name]),
      join(directory, 'node_modules', '@adea-ai', basename(sources[name])),
      'dir'
    )
  }
  const copiedManifestPath = join(directory, 'package.json')
  if (Object.keys(manifestChanges).length === 0) {
    copyFileSync(webManifestUrl, copiedManifestPath)
  } else {
    const manifest = JSON.parse(readFileSync(webManifestUrl, 'utf8'))
    manifest.dependencies = { ...manifest.dependencies, ...manifestChanges }
    writeFileSync(copiedManifestPath, JSON.stringify(manifest))
  }
  copyFileSync(new URL('../../../../bun.lock', import.meta.url), join(directory, 'bun.lock'))
  return {
    copies,
    entryDirectories,
    directory,
    webManifestUrl: pathToFileURL(copiedManifestPath),
  }
}

const gate = (install, candidateManifestPath = manifestPath) =>
  verifyInstalledPackages({
    manifestPath: candidateManifestPath,
    expectedHead: pin.revision,
    cpRoot,
    port: installedLeadSdkPort,
    installKind: 'registry',
    webManifestUrl: install.webManifestUrl,
    registryArchiveDirectory,
  })

function copyCandidateWithMutation(packageName, file, mutate) {
  const directory = mkdtempSync(join(tmpdir(), 'journey-candidate-'))
  directories.push(directory)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  let mutated = false
  for (const artifact of manifest.artifacts) {
    const original = resolve(dirname(manifestPath), artifact.archive)
    const archive = join(directory, artifact.archive)
    copyFileSync(original, archive)
    if (artifact.name !== packageName) continue
    const extraction = join(directory, `${artifact.name.split('/').at(-1)}-unpacked`)
    mkdirSync(extraction, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '-C', extraction])
    mutate(join(extraction, 'package', file))
    execFileSync('tar', ['-czf', archive, '-C', extraction, 'package'])
    const bytes = readFileSync(archive)
    artifact.bytes = bytes.length
    artifact.sha256 = createHash('sha256').update(bytes).digest('hex')
    mutated = true
  }
  if (!mutated) throw new Error(`CANDIDATE_PACKAGE_NOT_FOUND:${packageName}`)
  const copiedManifest = join(directory, 'candidate-manifest.json')
  writeFileSync(copiedManifest, JSON.stringify(manifest))
  return copiedManifest
}

describe('package identity gate refuses what is not the reviewed registry payload', () => {
  test('the actual installed consumer passes the full pinned source and package gate', async () => {
    const result = await gate({ webManifestUrl })
    expect(result.installKind).toBe('registry')
    expect(result.head).toBe(pin.revision)
    expect(Object.fromEntries(result.packages.map(({ name, version }) => [name, version]))).toEqual(
      expectedRegistryPackages
    )
    for (const entry of result.packages) expect(entry).not.toHaveProperty('differingFiles')
  }, 60000)

  test('an untouched copied install passes the full pinned source and package gate', async () => {
    const install = copyInstall()
    const result = await gate(install)
    expect(result.installKind).toBe('registry')
    expect(result.head).toBe(pin.revision)
    expect(Object.fromEntries(result.packages.map(({ name, version }) => [name, version]))).toEqual(
      expectedRegistryPackages
    )
    for (const entry of result.packages) expect(entry).not.toHaveProperty('differingFiles')
  }, 60000)

  test('a changed byte in an installed file is refused and names the package and file', async () => {
    const install = copyInstall()
    appendFileSync(join(install.copies['@adea-ai/contracts'], 'dist', 'graphs.js'), '\n// x')
    await expect(gate(install)).rejects.toThrow(/REGISTRY_PAYLOAD_MISMATCH:dist\/graphs\.js/)
  }, 60000)

  test('a changed lead contract file in runtime-sdk is refused', async () => {
    const install = copyInstall()
    appendFileSync(
      join(install.copies['@adea-ai/runtime-sdk'], 'dist', 'pi-durable-lead.js'),
      '\n// x'
    )
    await expect(gate(install)).rejects.toThrow(
      /REGISTRY_PAYLOAD_MISMATCH:dist\/pi-durable-lead\.js/
    )
  }, 60000)

  test('a file missing from the install is refused', async () => {
    const install = copyInstall()
    unlinkSync(join(install.copies['@adea-ai/sdk'], 'dist', 'operations.js'))
    await expect(gate(install)).rejects.toThrow('REGISTRY_PAYLOAD_FILE_SET_MISMATCH')
  }, 60000)

  test('a changed load field in an installed manifest is refused', async () => {
    const install = copyInstall()
    const file = join(install.copies['@adea-ai/contracts'], 'package.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...manifest, main: './dist/other.js' }))
    await expect(gate(install)).rejects.toThrow('REGISTRY_PAYLOAD_MISMATCH:package.json')
  }, 60000)

  test('a floating dependency range instead of an exact lockfile pin is refused', async () => {
    const install = copyInstall({ '@adea-ai/sdk': '^1.20.1' })
    await expect(gate(install)).rejects.toThrow('EXACT_REGISTRY_MANIFEST_PIN_REQUIRED')
  }, 60000)

  test('an SDK sibling contract substitution is refused even when package payloads are untouched', async () => {
    const install = copyInstall()
    const substituted = join(install.directory, 'substituted-contracts')
    cpSync(install.copies['@adea-ai/contracts'], substituted, { recursive: true })
    appendFileSync(join(substituted, 'dist', 'index.js'), '\n// sibling substitution')
    const dependency = join(
      install.entryDirectories['@adea-ai/sdk'],
      'node_modules',
      '@adea-ai',
      'contracts'
    )
    unlinkSync(dependency)
    symlinkSync(substituted, dependency, 'dir')
    await expect(gate(install)).rejects.toThrow('SDK_CONTRACTS_INSTANCE_MISMATCH')
  }, 60000)

  test('a runtime-sdk sibling contract substitution is refused even when package payloads are untouched', async () => {
    const install = copyInstall()
    const substituted = join(install.directory, 'substituted-runtime-contracts')
    cpSync(install.copies['@adea-ai/contracts'], substituted, { recursive: true })
    appendFileSync(join(substituted, 'dist', 'index.js'), '\n// sibling substitution')
    const dependency = join(
      install.entryDirectories['@adea-ai/runtime-sdk'],
      'node_modules',
      '@adea-ai',
      'contracts'
    )
    unlinkSync(dependency)
    symlinkSync(substituted, dependency, 'dir')
    await expect(gate(install)).rejects.toThrow('RUNTIME_SDK_CONTRACTS_INSTANCE_MISMATCH')
  }, 60000)

  test('a CP source archive payload change is checked separately from registry install identity', async () => {
    const install = copyInstall()
    const candidateManifest = copyCandidateWithMutation(
      '@adea-ai/contracts',
      'dist/graphs.js',
      (file) => appendFileSync(file, '\n// candidate archive change')
    )
    await expect(gate(install, candidateManifest)).rejects.toThrow(
      /INSTALLED_PAYLOAD_DIFFERS:@adea-ai\/contracts:package\/dist\/graphs\.js/
    )
  }, 60000)

  test('a CP source archive load-field change is checked separately from registry install identity', async () => {
    const install = copyInstall()
    const candidateManifest = copyCandidateWithMutation(
      '@adea-ai/contracts',
      'package.json',
      (file) => {
        const declared = JSON.parse(readFileSync(file, 'utf8'))
        writeFileSync(file, JSON.stringify({ ...declared, main: './dist/other.js' }))
      }
    )
    await expect(gate(install, candidateManifest)).rejects.toThrow(/@adea-ai\/contracts main/)
  }, 60000)
})
