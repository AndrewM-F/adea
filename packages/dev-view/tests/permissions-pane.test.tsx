// The permissions pane re-checks on window focus, which is how a person comes back from System
// Settings. A re-check that reports fresh objects must keep each row mounted, so the button the
// person used (Open System Settings) keeps keyboard focus instead of dropping it to the page.
// The DOM is registered before the components load because Solid's browser build decides what it
// is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { PermissionsPane } = await import('../src/permissions/permissions-pane')
const { macPermissionIds } = await import('@adea-ai/types/desktop-permissions')
const { pause } = await import('./until')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})
type Service = import('../src/permissions/service').MacPermissionsPageService

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => pause(5)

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

const refuse = async () => {
  throw new Error('no opener')
}

// The pane's own live region is hidden from sight, so it does not count.
const toasts = () => {
  const page = document.body.cloneNode(true) as HTMLElement
  page.querySelector('.dev-permissions')?.remove()
  return page.textContent ?? ''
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

  test('Request asks the service for the macOS prompt, then re-checks; Relaunch relaunches', async () => {
    const asked: string[] = []
    let relaunched = 0
    let microphone: 'not_determined' | 'granted' = 'not_determined'
    const asking: Service = {
      snapshot: async () => ({
        hostPlatform: 'macos',
        permissions: macPermissionIds.map((id) => ({
          id,
          ...(id === 'microphone'
            ? { state: microphone }
            : id === 'screen_recording'
              ? { state: 'denied' as const, note: 'relaunch_required' as const }
              : { state: 'granted' as const }),
          probedAt: new Date().toISOString(),
        })),
        probedAt: new Date().toISOString(),
      }),
      openSettings: async () => ({ opened: true }) as never,
      request: async (id) => {
        asked.push(id)
        microphone = 'granted'
      },
      relaunch: async () => {
        relaunched += 1
      },
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(() => <PermissionsPane service={asking} />, container)
    for (let tick = 0; tick < 4; tick += 1) await settle()
    const buttonIn = (id: string, label: string) =>
      [
        ...(container.querySelector(`[data-permission="${id}"]`)?.querySelectorAll('button') ?? []),
      ].find((candidate) => candidate.textContent === label) as HTMLButtonElement | undefined
    const request = buttonIn('microphone', 'Request')!
    // Every row offers the same words, so a button's name says which permission it is for.
    expect(request.getAttribute('aria-label')).toBe('Request: Microphone')
    request.focus()
    request.click()
    for (let tick = 0; tick < 4; tick += 1) await settle()
    expect(asked).toEqual(['microphone'])
    expect(buttonIn('microphone', 'Request')).toBeUndefined()
    // Request is gone; the keyboard goes on in the row, or at Check again when it offers no more.
    await pause(40)
    expect(document.activeElement?.textContent).toBe('Check again')
    expect(container.querySelector('[data-permission="screen_recording"]')?.textContent).toContain(
      'Relaunch to apply'
    )
    buttonIn('screen_recording', 'Relaunch')!.click()
    await settle()
    expect(relaunched).toBe(1)
    dispose()
  })

  test('Send test posts a notification, says what happened, and reads the answer back', async () => {
    let notifications: 'not_determined' | 'granted' = 'not_determined'
    let sent = 0
    const testing: Service = {
      ...service,
      snapshot: async () => ({
        hostPlatform: 'macos',
        permissions: macPermissionIds.map((id) => ({
          id,
          state: id === 'notifications' ? notifications : ('granted' as const),
          probedAt: new Date().toISOString(),
        })),
        probedAt: new Date().toISOString(),
      }),
      sendTestNotification: async () => {
        sent += 1
        // macOS asked on the first notification and the person allowed it.
        notifications = 'granted'
        return { sent: true }
      },
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(() => <PermissionsPane service={testing} />, container)
    for (let tick = 0; tick < 4; tick += 1) await settle()
    const row = () => container.querySelector('[data-permission="notifications"]')
    expect(row()?.textContent).toContain('Send a test to have macOS ask.')
    const send = row()?.querySelector<HTMLButtonElement>('[data-permission-action="send-test"]')
    expect(send?.textContent).toBe('Send test')
    send!.click()
    for (let tick = 0; tick < 6; tick += 1) await settle()
    expect(sent).toBe(1)
    expect(row()?.textContent).toContain('Granted')
    expect(row()?.textContent).toContain('Test sent. Check that it appeared.')
    // Still offered once granted: it is how a person checks notifications arrive.
    expect(row()?.querySelector('[data-permission-action="send-test"]')).not.toBeNull()
    dispose()
  })

  test('a row whose service cannot send a test offers no Send test', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(() => <PermissionsPane service={service} />, container)
    for (let tick = 0; tick < 4; tick += 1) await settle()
    expect(
      container.querySelector('[data-permission="notifications"] [data-permission-action]')
    ).toBeNull()
    dispose()
  })

  // The failure was only read out to a screen reader: the button seemed to do nothing.
  test('an action that failed says so on screen', async () => {
    const denied: Service = {
      ...service,
      snapshot: async () => {
        const next = await service.snapshot()
        return {
          ...next,
          permissions: next.permissions.map((report) => ({ ...report, state: 'denied' as const })),
        }
      },
      openSettings: refuse,
      relaunch: refuse,
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <>
          <Toaster />
          <PermissionsPane service={denied} />
        </>
      ),
      container
    )
    for (let tick = 0; tick < 4; tick += 1) await settle()
    const press = async (kind: string) => {
      container
        .querySelector<HTMLButtonElement>(
          `[data-permission="screen_recording"] [data-permission-action="${kind}"]`
        )!
        .click()
      for (let tick = 0; tick < 4; tick += 1) await settle()
    }
    await press('open-settings')
    expect(toasts()).toContain('Could not open System Settings')
    await press('relaunch')
    expect(toasts()).toContain('Could not relaunch ADEA')
    dispose()
  })
})
