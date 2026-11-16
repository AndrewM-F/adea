import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { render } = await import('solid-js/web')
const { default: SkillsPane } = await import('../../src/skills-pane')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('shows and rescans skills installed on this device', async () => {
  let reads = 0
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <SkillsPane
        read={async () => {
          reads += 1
          return [
            {
              name: 'Review',
              description: 'Review changes',
              path: '/skills/review',
              source: 'user',
            },
          ]
        }}
      />
    ),
    root
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(root.textContent).toContain('Review changes')
  ;(root.querySelector('[aria-label="Rescan installed skills"]') as HTMLButtonElement).click()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(reads).toBe(2)
  dispose()
  root.remove()
})

const skill = (name: string, source: string, path = `/${source}/${name}`) => ({
  name,
  source,
  path,
})

test('groups skills as Global then by harness, listing each name once', async () => {
  const { groupInstalledSkills } = await import('../../src/skills-pane')
  const groups = groupInstalledSkills([
    skill('review', 'Agents, Claude Code'),
    skill('agents-sdk', 'Claude Code plugins', '/cache/1.0/agents-sdk'),
    skill('agents-sdk', 'Claude Code plugins', '/cache/1.1/agents-sdk'),
    skill('deploy', 'Claude Code'),
    skill('lint', 'Codex'),
  ])
  expect(groups.map((group) => [group.title, group.skills.map((item) => item.name)])).toEqual([
    ['Global', ['review']],
    ['Claude Code', ['agents-sdk', 'deploy']],
    ['Codex', ['lint']],
  ])
})

test('each group is its own section with a count', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <SkillsPane
        read={async () => [
          { name: 'Review', path: '/a', source: 'Agents' },
          { name: 'Plan', path: '/b', source: 'Codex' },
        ]}
      />
    ),
    root
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  const titles = [...root.querySelectorAll('[data-skill-group]')].map((section) =>
    section.getAttribute('data-skill-group')
  )
  expect(titles).toEqual(['Global', 'Codex'])
  expect(root.textContent).toContain('Global · 1')
  expect(root.querySelectorAll('[aria-label="Rescan installed skills"]')).toHaveLength(1)
  dispose()
  root.remove()
})
