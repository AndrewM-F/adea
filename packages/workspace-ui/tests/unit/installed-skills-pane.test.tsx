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
              source: 'Agents',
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

test('Global is the first tab and the one shown; each harness is a tab with its mark', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <SkillsPane
        read={async () => [
          { name: 'Review', path: '/a', source: 'Agents' },
          { name: 'Plan', path: '/b', source: 'Codex' },
          { name: 'Ship', path: '/c', source: 'Pi' },
        ]}
      />
    ),
    root
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  const tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')]
  expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual([
    'Global, 1',
    'Codex, 1',
    'Pi, 1',
  ])
  expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
  expect(tabs[1]!.querySelector('[data-harness-mark="codex"]')).not.toBeNull()
  expect(tabs[2]!.querySelector('[data-harness-mark="pi"]')).not.toBeNull()
  expect(root.querySelector('[data-skill-group="Global"]')?.textContent).toContain('Review')
  expect(root.textContent).not.toContain('Plan')
  expect(root.querySelectorAll('[aria-label="Rescan installed skills"]')).toHaveLength(1)
  dispose()
  root.remove()
})

test('Global stays the first tab when only harness folders hold skills', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => <SkillsPane read={async () => [{ name: 'Plan', path: '/b', source: 'Codex' }]} />,
    root
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  const tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')]
  expect(tabs.map((tab) => tab.dataset.skillTab)).toEqual(['Global', 'Codex'])
  expect(root.textContent).toContain('No skills shared by every harness.')
  dispose()
  root.remove()
})

test('skills are cards in a two-column grid; a card opens the skill in full', async () => {
  const description = 'Review changes. '.repeat(40).trim()
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <SkillsPane
        read={async () => [
          { name: 'Review', description, path: '/skills/review/SKILL.md', source: 'Agents' },
          { name: 'Plan', path: '/skills/plan/SKILL.md', source: 'Agents' },
        ]}
      />
    ),
    root
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  const grid = root.querySelector('[role="list"]')!
  expect(grid.className).toContain('md:grid-cols-2')
  const cards = [...root.querySelectorAll<HTMLButtonElement>('[data-skill-card]')]
  expect(cards.map((card) => card.dataset.skillCard)).toEqual(['Plan', 'Review'])
  expect(cards[1]!.querySelector('.line-clamp-2')?.textContent).toBe(description)
  cards[1]!.click()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const detail = root.querySelector('[data-skill-detail="Review"]')!
  expect(detail.textContent).toContain(description)
  expect(detail.textContent).toContain('/skills/review/SKILL.md')
  expect(detail.textContent).toContain('From Agents')
  expect(root.querySelector('[role="tab"]')).toBeNull()
  const back = [...detail.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Back to skills')
  )!
  back.click()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(root.querySelector('[data-skill-detail]')).toBeNull()
  expect(root.querySelectorAll('[data-skill-card]')).toHaveLength(2)
  dispose()
  root.remove()
})
