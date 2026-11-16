import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createRoot, getOwner } = await import('solid-js')
const { workspaceSwitcherItems } = await import('../src/components/workspace-top-bar')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const built = () => document.querySelectorAll('.workspace-identity-mark').length

const workspaces = [
  { id: 'w1', name: 'Work', accent: null, logo: { kind: 'box' }, isPersonal: false },
  { id: 'w2', name: 'Home', accent: null, logo: { kind: 'home' }, isPersonal: true },
] as never

test('reading the switcher rows builds no mark; each placement builds its own', () => {
  // The switcher reads its rows from event handlers too, where nothing owns
  // what is built. A mark built there was never disposed.
  const items = workspaceSwitcherItems(workspaces)
  expect(items.map(({ id, name, fixed }) => ({ id, name, fixed }))).toEqual([
    { id: 'w1', name: 'Work', fixed: false },
    { id: 'w2', name: 'Home', fixed: true },
  ])
  expect(items.every((item) => typeof item.mark === 'function')).toBe(true)
  expect(built()).toBe(0)
  createRoot((dispose) => {
    expect(getOwner()).not.toBeNull()
    const mark = (items[0]!.mark as () => Node)()
    document.body.append(mark)
    expect(document.querySelector('[data-workspace-icon="box"]')).not.toBeNull()
    dispose()
  })
})
