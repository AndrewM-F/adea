// Release history in CHANGELOG.md is kept, never rewritten: a release that reused 0.117.0 once
// replaced the notes of the tagged v0.117.0 release (adea!45, !48).
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const changelog = readFileSync(resolve(import.meta.dir, '../..', 'CHANGELOG.md'), 'utf8')

function section(version: string): string {
  const start = changelog.indexOf(`## [${version}]`)
  expect(start).toBeGreaterThan(-1)
  const end = changelog.indexOf('\n## ', start + 1)
  return changelog.slice(start, end === -1 ? undefined : end)
}

test('each version has one section, newest first', () => {
  // Jump over release prose, then require the same line-start and full version at each candidate.
  const heading = /^## \[(\d+)\.(\d+)\.(\d+)\]/my
  const versions: number[][] = []
  for (let at = changelog.indexOf('## ['); at >= 0; at = changelog.indexOf('## [', at + 4)) {
    heading.lastIndex = at
    const match = heading.exec(changelog)
    if (match) versions.push([Number(match[1]), Number(match[2]), Number(match[3])])
  }
  const keys = versions.map((parts) => parts.join('.'))
  expect(new Set(keys).size).toBe(keys.length)
  for (let index = 1; index < versions.length; index++) {
    const [a, b] = [versions[index - 1]!, versions[index]!]
    expect(a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!).toBeGreaterThan(0)
  }
})

test('0.117.0 keeps the tagged release notes beside the later reuse of the version', () => {
  const notes = section('0.117.0')
  for (const commit of ['d5cc6fc', '19ead82', '06d44ee', '58a6415'])
    expect(notes).toContain(`[${commit}]`)
})
