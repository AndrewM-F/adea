import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseSkillFrontmatter, scanInstalledSkills } from '../shell/src/dev-runtime/skills/scan'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function skill(home: string, path: string[], body: string) {
  const directory = join(home, ...path)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'SKILL.md'), body)
  return directory
}

describe('installed skills scan', () => {
  test('reads name and description from frontmatter', () => {
    expect(
      parseSkillFrontmatter(
        '---\nname: release-notes\ndescription: "Writes release notes."\n---\n# x'
      )
    ).toEqual({ name: 'release-notes', description: 'Writes release notes.' })
    expect(
      parseSkillFrontmatter('---\nname: a\ndescription: >\n  Two\n  lines.\nlicense: MIT\n---')
    ).toEqual({
      name: 'a',
      description: 'Two lines.',
    })
    expect(parseSkillFrontmatter('# No frontmatter')).toEqual({})
  })

  test('follows links, lists a shared skill once and finds nested and plugin skills', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-skills-'))
    homes.push(home)
    const shared = skill(home, ['.agents', 'skills', 'review'], '---\nname: review\n---')
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
    symlinkSync(shared, join(home, '.claude', 'skills', 'review'))
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    symlinkSync(join(home, '.agents', 'skills'), join(home, '.pi', 'agent', 'skills'))
    skill(home, ['.codex', 'skills', '.system', 'plan'], 'no frontmatter')
    skill(
      home,
      ['.claude', 'plugins', 'synced', 'org_acct', 'uuid', 'skills', 'docs'],
      '---\nname: docs\ndescription: Docs.\n---'
    )
    skill(home, ['.claude', 'plugins', 'marketplaces', 'official', 'skills', 'unused'], '---\n---')
    skill(
      home,
      ['.claude', 'skills', 'review-extra', 'nested-not-a-skill'],
      '---\nname: inner\n---'
    )

    const found = await scanInstalledSkills(home)
    expect(found.map((entry) => [entry.name, entry.source])).toEqual([
      ['docs', 'Claude Code plugins'],
      ['inner', 'Claude Code'],
      ['plan', 'Codex'],
      ['review', 'Agents, Claude Code, Pi'],
    ])
    expect(found.find((entry) => entry.name === 'docs')?.description).toBe('Docs.')
  })

  test('a machine with no skills folders has no skills', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-skills-'))
    homes.push(home)
    expect(await scanInstalledSkills(home)).toEqual([])
  })
})
