// Hermetic: the harness skills path table, resolved for a given home, environment and project.
import { describe, expect, test } from 'bun:test'

import { resolveSkillRoots, rulesFromUpstreamAgents } from '../shell/src/dev-runtime/skills/paths'

const home = '/home/me'
const byPath = (roots: ReturnType<typeof resolveSkillRoots>) =>
  Object.fromEntries(roots.map((root) => [root.path, root.harnesses]))

describe('skills path table', () => {
  test('global scope: the shared .agents folder is one root seen by Pi and Codex', () => {
    const roots = byPath(resolveSkillRoots({ home, env: {}, scopes: ['global'] }))
    expect(roots['/home/me/.agents/skills']).toEqual(['codex', 'pi'])
    expect(roots['/home/me/.pi/agent/skills']).toEqual(['pi'])
    expect(roots['/home/me/.codex/skills']).toEqual(['codex'])
    expect(roots['/home/me/.claude/skills']).toEqual(['claude-code'])
    expect(roots['/home/me/.cursor/skills']).toEqual(['other:Cursor'])
  })

  test('CODEX_HOME and CLAUDE_CONFIG_DIR move those harnesses, relative values are ignored', () => {
    const roots = byPath(
      resolveSkillRoots({
        home,
        env: { CODEX_HOME: '/opt/codex', CLAUDE_CONFIG_DIR: 'relative/claude' },
        scopes: ['global'],
      })
    )
    expect(roots['/opt/codex/skills']).toEqual(['codex'])
    expect(roots['/home/me/.codex/skills']).toBeUndefined()
    expect(roots['/home/me/.claude/skills']).toEqual(['claude-code'])
  })

  test("PI_CODING_AGENT_DIR moves Pi's own global folder; the shared .agents folder stays", () => {
    const roots = byPath(
      resolveSkillRoots({ home, env: { PI_CODING_AGENT_DIR: '/opt/pi' }, scopes: ['global'] })
    )
    expect(roots['/opt/pi/skills']).toEqual(['pi'])
    expect(roots['/home/me/.pi/agent/skills']).toBeUndefined()
    expect(roots['/home/me/.agents/skills']).toEqual(['codex', 'pi'])
    const relative = byPath(
      resolveSkillRoots({ home, env: { PI_CODING_AGENT_DIR: 'pi' }, scopes: ['global'] })
    )
    expect(relative['/home/me/.pi/agent/skills']).toEqual(['pi'])
    const tilde = byPath(
      resolveSkillRoots({ home, env: { PI_CODING_AGENT_DIR: '~/pi-agent' }, scopes: ['global'] })
    )
    expect(tilde['/home/me/pi-agent/skills']).toEqual(['pi'])
  })

  test('project scope walks every folder of the ancestry and nothing global', () => {
    const roots = resolveSkillRoots({
      home,
      env: {},
      scopes: ['project'],
      projectDirs: ['/w/repo/pkg', '/w/repo'],
    })
    const paths = byPath(roots)
    expect(paths['/w/repo/pkg/.agents/skills']).toEqual(['codex', 'pi'])
    expect(paths['/w/repo/.claude/skills']).toEqual(['claude-code'])
    expect(paths['/w/repo/.pi/skills']).toEqual(['pi'])
    expect(roots.every((root) => root.scope === 'project' && root.projectDir)).toBe(true)
  })

  test('upstream agents join as read-only other: rules; managed ids keep ADEA table', () => {
    const rules = rulesFromUpstreamAgents(
      [
        {
          id: 'codex',
          name: 'Codex',
          projectSkillsDir: '.agents/skills',
          globalSkillsDir: '/home/me/.agents/skills',
        },
        {
          id: 'amp',
          name: 'Amp',
          projectSkillsDir: '.agents/skills',
          globalSkillsDir: '/home/me/.config/amp/skills',
        },
        { id: 'bad', name: 'Bad', projectSkillsDir: '../x', globalSkillsDir: '/etc/skills' },
      ],
      home
    )
    expect(rules).toEqual([
      {
        harness: 'other:Amp',
        scope: 'project',
        base: 'project',
        segments: ['.agents', 'skills'],
        depth: 3,
      },
      {
        harness: 'other:Amp',
        scope: 'global',
        base: 'home',
        segments: ['.config', 'amp', 'skills'],
        depth: 3,
      },
    ])
  })
})
