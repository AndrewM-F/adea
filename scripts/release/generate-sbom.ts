#!/usr/bin/env bun
// Emits a CycloneDX 1.5 software bill of materials for the locked dependency graph.
//
//   bun scripts/release/generate-sbom.ts [--out sbom.cdx.json]
//
// The inventory comes from bun.lock alone, so it describes the bytes the lockfile
// resolves rather than whatever happens to be installed. Nothing is fetched, and the
// output has no timestamp, so the same lock always produces the same document and a
// diff of the artifact is a diff of the dependencies.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')

/** bun.lock is JSON with trailing commas; strip them without touching strings. */
export function stripJsonc(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let next = i + 1
      while (next < text.length && /\s/.test(text[next])) next++
      if (text[next] === '}' || text[next] === ']') continue
    }
    out += char
  }
  return out
}

const encodePart = (part: string): string => encodeURIComponent(part).replace(/%2F/gi, '/')

/** `pkg:npm/%40scope/name@1.2.3`, percent-encoding the scope sigil only. */
export function npmPurl(name: string, version: string): string {
  if (name.startsWith('@')) {
    const [scope, pkg] = name.slice(1).split('/')
    return `pkg:npm/%40${encodePart(scope)}/${encodePart(pkg ?? '')}@${version}`
  }
  return `pkg:npm/${encodePart(name)}@${version}`
}

/** CycloneDX wants hex; Bun records the registry integrity as base64 SRI. */
export function hexFromSri(integrity: string): string | undefined {
  const match = /^sha512-(.+)$/.exec(integrity)
  if (!match) return undefined
  return Buffer.from(match[1], 'base64').toString('hex')
}

/** The part of bun.lock this reads: each package entry is an array whose first field is `name@version`. */
export interface BunLock {
  packages?: Record<string, unknown>
}

/** The root manifest fields the SBOM names its application with. */
export interface SbomManifest {
  name: string
  version: string
  license: string
}

/** One registry package the lockfile resolves. */
export interface LockedPackage {
  name: string
  version: string
  integrity: string
}

/** Every registry package the lockfile resolves, deduplicated by name and version. */
export function lockedPackages(lock: BunLock): LockedPackage[] {
  const found = new Map<string, LockedPackage>()
  for (const entry of Object.values(lock.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    const reference = entry[0]
    const split = reference.lastIndexOf('@')
    if (split < 1) continue
    const name = reference.slice(0, split)
    const version = reference.slice(split + 1)
    if (!/^\d/.test(version)) continue
    const integrity = entry.find(
      (field): field is string => typeof field === 'string' && field.startsWith('sha512-')
    )
    if (!integrity) continue
    found.set(`${name}@${version}`, { name, version, integrity })
  }
  return [...found.values()].toSorted((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)
  )
}

export function buildBom({ lock, manifest }: { lock: BunLock; manifest: SbomManifest }) {
  const components = lockedPackages(lock).map(({ name, version, integrity }) => {
    const hash = hexFromSri(integrity)
    return {
      type: 'library',
      'bom-ref': npmPurl(name, version),
      name,
      version,
      purl: npmPurl(name, version),
      ...(hash ? { hashes: [{ alg: 'SHA-512', content: hash }] } : {}),
    }
  })
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      tools: [{ vendor: 'Adea', name: 'generate-sbom', version: '1.5' }],
      component: {
        type: 'application',
        'bom-ref': `${manifest.name}@${manifest.version}`,
        name: manifest.name,
        version: manifest.version,
        licenses: [{ license: { id: manifest.license } }],
      },
    },
    components,
  }
}

function main(argv: readonly string[]): number {
  const outIndex = argv.indexOf('--out')
  const out = outIndex === -1 ? 'sbom.cdx.json' : argv[outIndex + 1]
  if (outIndex !== -1 && (!out || out.startsWith('--'))) {
    console.error('usage: bun scripts/release/generate-sbom.ts [--out <path>]')
    return 2
  }
  const bom = buildBom({
    lock: JSON.parse(stripJsonc(read('bun.lock'))),
    manifest: JSON.parse(read('package.json')),
  })
  const text = `${JSON.stringify(bom, null, 2)}\n`
  writeFileSync(resolve(process.cwd(), out), text)
  console.log(`${bom.components.length} components written to ${out}`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
