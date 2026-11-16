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
