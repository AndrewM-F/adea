// Hermetic: where an install puts a skill for the selected harnesses, and which staged paths are
// safe to write. No file system.
import { describe, expect, test } from 'bun:test'

import {
  isSafeRelativePath,
  resolveSkillTargets,
  skillFolderName,
} from '../shell/src/dev-runtime/skills/targets'

const home = '/home/me'
const targets = (
  harnesses: ('pi' | 'codex' | 'claude-code')[],
  scope: 'global' | 'project' = 'global',
  env: Record<string, string> = {}
) =>
  resolveSkillTargets({
    scope,
    ...(scope === 'project' ? { projectRoot: '/work/app' } : {}),
    home,
    env,
    harnesses,
    folder: 'hello',
  })

describe('skill install targets', () => {
  test('Pi and Codex share the .agents folder; Claude Code gets a link to it', () => {
    expect(targets(['pi', 'codex', 'claude-code'])).toEqual({
      canonical: '/home/me/.agents/skills/hello',
      canonicalHarnesses: ['pi', 'codex'],
      links: [{ harness: 'claude-code', path: '/home/me/.claude/skills/hello' }],
      alsoVisibleTo: [],
    })
  })

  test('one harness alone gets its own folder, so no other harness reads it', () => {
    expect(targets(['pi'])).toMatchObject({
      canonical: '/home/me/.pi/agent/skills/hello',
      links: [],
      alsoVisibleTo: [],
    })
    expect(targets(['codex'], 'global', { CODEX_HOME: '/opt/codex' })).toMatchObject({
      canonical: '/opt/codex/skills/hello',
      alsoVisibleTo: [],
    })
    expect(targets(['claude-code'], 'global', { CLAUDE_CONFIG_DIR: '/c' }).canonical).toBe(
      '/c/skills/hello'
    )
    expect(targets(['pi'], 'global', { PI_CODING_AGENT_DIR: '/p' }).canonical).toBe(
      '/p/skills/hello'
    )
    expect(targets(['pi'], 'global', { PI_CODING_AGENT_DIR: 'relative/pi' }).canonical).toBe(
      '/home/me/.pi/agent/skills/hello'
    )
  })

  test('Codex alone in a project uses .agents, which Pi also reads, and says so', () => {
    expect(targets(['codex'], 'project')).toMatchObject({
      canonical: '/work/app/.agents/skills/hello',
      alsoVisibleTo: ['pi'],
    })
    expect(targets(['pi'], 'project').canonical).toBe('/work/app/.pi/skills/hello')
  })

  test('no harness, a relative project folder or a project folder on global scope is refused', () => {
    expect(() => targets([])).toThrow('choose at least one harness')
    expect(() =>
      resolveSkillTargets({
        scope: 'project',
        projectRoot: 'app',
        home,
        env: {},
        harnesses: ['pi'],
        folder: 'hello',
      })
    ).toThrow('absolute')
    expect(() =>
      resolveSkillTargets({
        scope: 'project',
        projectRoot: '/work/../etc',
        home,
        env: {},
        harnesses: ['pi'],
        folder: 'hello',
      })
    ).toThrow('absolute')
    expect(() =>
      resolveSkillTargets({
        scope: 'global',
        projectRoot: '/work/app',
        home,
        env: {},
        harnesses: ['pi'],
        folder: 'hello',
      })
    ).toThrow('project folder')
  })

  test('folder names follow upstream and cannot climb out of the skills folder', () => {
    expect(skillFolderName('My Skill')).toBe('my-skill')
    expect(skillFolderName('../../escape')).toBe('escape')
    expect(skillFolderName('...')).toBe('unnamed-skill')
  })

  test('staged paths must be plain relative paths', () => {
    expect(isSafeRelativePath('SKILL.md')).toBe(true)
    expect(isSafeRelativePath('scripts/run.sh')).toBe(true)
    for (const path of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', './a', 'C:x', 'a\\b', 'a\nb'])
      expect(isSafeRelativePath(path)).toBe(false)
    expect(isSafeRelativePath('a'.repeat(1025))).toBe(false)
  })
})
