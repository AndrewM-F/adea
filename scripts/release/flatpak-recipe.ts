#!/usr/bin/env bun
// The parts of Adea's Flatpak that its build (flatpak-package.sh) and its signed repository
// (flatpak-repository.sh) must agree on (adea#501).
//
//   flatpak-recipe.ts stage <release.json> <new-dir> <feed-base> <tag>
//       Writes the recipe for the release's exact linux-x64 archive.
//   flatpak-recipe.ts check-metadata <recipe.json> <metadata>
//       Fails unless a built Flatpak has exactly the permissions the recipe asks for.
//   flatpak-recipe.ts fetch <tag> <new-dir>
//       Downloads the Flatpak the hosted workflow kept for the tag, with WINGET_GITHUB_TOKEN.
//       Exit 44 when there is none.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { downloadMirrorArtifact, MIRROR } from './mirror-artifact.ts'

const policy = join(import.meta.dir, '../../apps/desktop/release-policy')
const APP = 'dev.adea.desktop'
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
/** Kept by .github/workflows/flatpak-package.yml, one per release tag. */
export const PACKAGE_PREFIX = 'flatpak-package-'

type Release = {
  tag?: string
  publishedAt?: string
  assets?: { name: string; size: number; sha256: string }[]
}
type Module = { name: string; 'build-options'?: Record<string, unknown> }
type Manifest = {
  'app-id': string
  runtime: string
  'runtime-version': string
  sdk: string
  command: string
  'finish-args': string[]
  modules: Module[]
}

export async function stageRecipe(release: Release, target: string, feed: string, tag: string) {
  if (release.tag !== tag) throw new Error(`release.json does not describe ${tag}`)
  const rows = (release.assets ?? []).filter((row) => row.name === `Adea-${tag}-linux-x64.tar.zst`)
  if (rows.length !== 1) throw new Error('the release has no linux-x64 archive')
  const { name, size, sha256 } = rows[0]!
  // Without a date Flatpak shows no version. The channel is left out: it turns from Daily to Stable
  // between the build and the signing.
  const { publishedAt } = release
  if (publishedAt === undefined || new Date(publishedAt).toString() === 'Invalid Date')
    throw new Error('the release has no publication time')
  const { stageFlatpakRecipe } = (await import(
    join(policy, '../node_modules/@adea-ai/app-framework-release-tools/dist/index.js')
  )) as { stageFlatpakRecipe: (...args: unknown[]) => Promise<void> }
  await stageFlatpakRecipe(
    target,
    join(policy, 'flatpak'),
    feed,
    tag,
    { name, size, sha256 },
    { publishedAt: new Date(publishedAt).toISOString() },
    APP
  )
  // The release's programs go in as published. flatpak-builder would otherwise strip them, and then
  // nothing could compare them with the release.
  const path = join(target, `${APP}.json`)
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Manifest
  manifest.modules.at(-1)!['build-options'] = { 'no-debuginfo': true }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
}

const CONTEXT: Record<string, string> = {
  share: 'shared',
  socket: 'sockets',
  device: 'devices',
  filesystem: 'filesystems',
}

/** The `[section] key=value` lines a Flatpak built from this recipe has. */
export function expectedMetadata(manifest: Manifest): string[] {
  const version = manifest['runtime-version']
  const lines = [
    `[Application] name=${manifest['app-id']}`,
    `[Application] runtime=${manifest.runtime}/x86_64/${version}`,
    `[Application] sdk=${manifest.sdk}/x86_64/${version}`,
    `[Application] command=${manifest.command}`,
  ]
  const context = new Map<string, string[]>()
  for (const arg of manifest['finish-args']) {
    const [, option = '', value = ''] = /^--([a-z-]+)=(.+)$/.exec(arg) ?? []
    const key = CONTEXT[option]
    if (key) context.set(key, [...(context.get(key) ?? []), value])
    else if (option === 'talk-name') lines.push(`[Session Bus Policy] ${value}=talk`)
    else if (option === 'env') lines.push(`[Environment] ${value}`)
    else throw new Error(`unknown permission in the recipe: ${arg}`)
  }
  for (const [key, values] of context)
    lines.push(`[Context] ${key}=${values.toSorted().join(';')};`)
  return lines.toSorted()
}

/** The same lines from a built Flatpak, without what flatpak-builder records about the build. */
export function actualMetadata(text: string): string[] {
  const lines: string[] = []
  let section = ''
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    if (/^\[.*\]$/.test(line)) {
      section = line
      continue
    }
    if (section === '[Build]' || section === `[Extension ${APP}.Debug]`) continue
    const at = line.indexOf('=')
    const value = line.slice(at + 1)
    const sorted =
      section === '[Context]'
        ? `${value
            .split(';')
            .filter((item) => item)
            .toSorted()
            .join(';')};`
        : value
    lines.push(`${section} ${line.slice(0, at)}=${sorted}`)
  }
  return lines.toSorted()
}

export function metadataProblems(manifest: Manifest, text: string): string[] {
  const expected = expectedMetadata(manifest)
  const actual = actualMetadata(text)
  return [
    ...expected.filter((line) => !actual.includes(line)).map((line) => `missing: ${line}`),
    ...actual.filter((line) => !expected.includes(line)).map((line) => `unexpected: ${line}`),
  ]
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv
  if (command === 'stage' && args.length === 4) {
    const [release, target, feed, tag] = args as [string, string, string, string]
    await stageRecipe(JSON.parse(readFileSync(release, 'utf8')) as Release, target, feed, tag)
    return 0
  }
  if (command === 'check-metadata' && args.length === 2) {
    const problems = metadataProblems(
      JSON.parse(readFileSync(args[0]!, 'utf8')) as Manifest,
      readFileSync(args[1]!, 'utf8')
    )
    for (const problem of problems) console.error(problem)
    return problems.length ? 1 : 0
  }
  if (command === 'fetch' && args.length === 2) {
    const [tag, dir] = args as [string, string]
    if (!TAG.test(tag)) throw new Error(`Not a release tag: ${tag}`)
    const token = process.env.WINGET_GITHUB_TOKEN
    if (!token) {
      console.error('WINGET_GITHUB_TOKEN is not set; the hosted Flatpak cannot be read')
      return 44
    }
    if (await downloadMirrorArtifact(PACKAGE_PREFIX + tag, token, dir)) return 0
    console.error(`no ${PACKAGE_PREFIX}${tag} artifact on ${MIRROR}`)
    return 44
  }
  console.error('usage: flatpak-recipe.ts stage|check-metadata|fetch <arguments>')
  return 2
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
