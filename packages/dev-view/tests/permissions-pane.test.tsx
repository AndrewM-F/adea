// The permissions pane re-checks on window focus, which is how a person comes back from System
// Settings. A re-check that reports fresh objects must keep each row mounted, so the button the
// person used (Open System Settings) keeps keyboard focus instead of dropping it to the page.
// The DOM is registered before the components load because Solid's browser build decides what it
// is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { PermissionsPane } = await import('../src/permissions/permissions-pane')
const { macPermissionIds } = await import('@adea-ai/types/desktop-permissions')
type Service = import('../src/permissions/service').MacPermissionsPageService

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

let snapshots = 0
const service: Service = {
  snapshot: async () => {
    snapshots += 1
    return {
      hostPlatform: 'macos',
      permissions: macPermissionIds.map((id) => ({
        id,
        state: 'not_determined' as const,
        probedAt: new Date().toISOString(),
      })),
      probedAt: new Date().toISOString(),
    }
  },
  openSettings: async () => ({ opened: true }) as never,
}

describe('Permissions pane', () => {
  test('a re-check on window focus keeps the focused row action mounted and focused', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(() => <PermissionsPane service={service} />, container)
    for (let tick = 0; tick < 4; tick += 1) await settle()
    const row = container.querySelector('[data-permission="accessibility"]')
    const button = [...(row?.querySelectorAll('button') ?? [])].find(
      (candidate) => candidate.textContent === 'Open System Settings'
    ) as HTMLButtonElement | undefined
    expect(button).toBeDefined()
    button!.focus()
    expect(document.activeElement).toBe(button!)
    const before = snapshots
    window.dispatchEvent(new Event('focus'))
    for (let tick = 0; tick < 4; tick += 1) await settle()
    expect(snapshots).toBe(before + 1)
    expect(button!.isConnected).toBe(true)
    expect(document.activeElement).toBe(button!)
    dispose()
  })
})
