// An Agent's Customize › Notifications, used as a person uses it: the four switches save that
// agent's own choices, quiet hours save From, To and the zone, and a failed save puts the shown
// value back with a toast, never an inline alert. The DOM is registered before the components load
// because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { defaultWorkspacePreferences } = await import('../../src/platform')
const { normalizeWorkspacePreferences } = await import('../../src/preferences')
const { AgentNotificationsSection, timeZoneLabel } =
  await import('../../src/agent-notifications-section')
const { QUIET_HOUR_OPTIONS } = await import('@adea-ai/types/notification-preferences')
type Preferences = import('../../src/platform').WorkspacePreferences

const disposers: Array<() => void> = []
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never saw ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const agent = { id: 'agent-1', name: 'Octy' } as never

function mount(options: { fail?: boolean } = {}) {
  let saved: Preferences = defaultWorkspacePreferences
  const patches: Partial<Preferences>[] = []
  const settings = {
    load: async () => saved,
    save: async (next: Preferences) => (saved = next),
    update: async (patch: Partial<Preferences>) => {
      patches.push(patch)
      if (options.fail) throw new Error('disk full')
      saved = normalizeWorkspacePreferences({ ...saved, ...patch })
      return saved
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(() => <AgentNotificationsSection agent={agent} settings={settings} />, host)
  )
  const switchFor = (label: string) =>
    host.querySelector<HTMLElement>(
      `[aria-label="${label}"] input, input[aria-label="${label}"]`
    ) ?? host.querySelector<HTMLElement>(`[aria-label="${label}"]`)
  return { host, patches, saved: () => saved, switchFor }
}

describe('agent notifications', () => {
  test('shows the four choices with the defaults and saves this agent only', async () => {
    const view = mount()
    await waitFor(() => view.host.textContent?.includes('Notify me when') ?? false, 'the section')
    for (const text of [
      'A task needs input or approval',
      'Always, even in quiet hours',
      'A task is ready for review',
      'A task finishes',
      'Only when you started it',
      'An automation finds something',
      'Quiet checks never notify',
      'Quiet hours',
      'From',
      'To',
      'Time zone',
    ])
      expect(view.host.textContent).toContain(text)
    view.switchFor('A task finishes')!.click()
    await waitFor(() => view.patches.length === 1, 'a save')
    expect(view.saved().agentNotifications).toEqual({
      'agent-1': {
        needsDecision: true,
        readyForReview: true,
        finished: true,
        automationFinding: true,
      },
    })
    expect(recordedTitles()).toEqual([])
  })

  test('a failed save puts the switch back and says so in a toast', async () => {
    const view = mount({ fail: true })
    await waitFor(() => view.host.textContent?.includes('Notify me when') ?? false, 'the section')
    view.switchFor('Quiet hours')!.click()
    await waitFor(() => recordedTitles().length > 0, 'the toast')
    expect(recordedTitles()).toEqual(['Couldn’t save notifications. Try again.'])
    expect(view.saved().quietHours.enabled).toBe(false)
    expect(view.host.querySelector('[role="alert"]')).toBeNull()
  })

  test('a second change made while the first is saving is not lost', async () => {
    let saved: Preferences = defaultWorkspacePreferences
    const answers: (() => void)[] = []
    const settings = {
      load: async () => saved,
      save: async (next: Preferences) => (saved = next),
      update: async (patch: Partial<Preferences>) => {
        saved = normalizeWorkspacePreferences({ ...saved, ...patch })
        const answer = saved
        await new Promise<void>((resolve) => answers.push(resolve))
        return answer
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(
      render(() => <AgentNotificationsSection agent={agent} settings={settings} />, host)
    )
    await waitFor(() => host.textContent?.includes('Notify me when') ?? false, 'the section')
    const press = async (label: string) => {
      const count = answers.length
      const control =
        host.querySelector<HTMLElement>(`[aria-label="${label}"] input`) ??
        host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!
      control.click()
      await waitFor(() => answers.length === count + 1, `${label} saving`)
    }
    // Finished starts off; the other two start on.
    await press('A task finishes')
    await press('A task is ready for review')
    // The first answer does not hold the second change yet.
    answers[0]!()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await press('An automation finds something')
    for (const answer of answers) answer()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(saved.agentNotifications?.['agent-1']).toEqual({
      needsDecision: true,
      readyForReview: false,
      finished: true,
      automationFinding: false,
    })
  })

  test('preferences that could not be read offer another try', async () => {
    let refuse = true
    const settings = {
      load: async () => {
        if (refuse) throw new Error('locked')
        return defaultWorkspacePreferences
      },
      save: async (next: Preferences) => next,
    }
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(
      render(() => <AgentNotificationsSection agent={agent} settings={settings} />, host)
    )
    const retry = () =>
      [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Try again')
    await waitFor(() => retry() !== undefined, 'the retry')
    expect(host.querySelector('[aria-label="Loading notifications"]')).toBeNull()
    refuse = false
    retry()!.click()
    await waitFor(() => host.textContent?.includes('Notify me when') ?? false, 'the section')
  })

  test('offers every half hour and names a zone by its city', () => {
    expect(QUIET_HOUR_OPTIONS).toHaveLength(48)
    expect(QUIET_HOUR_OPTIONS.find((option) => option.value === '22:00')?.label).toBe('10:00 PM')
    expect(QUIET_HOUR_OPTIONS[0]).toEqual({ value: '00:00', label: '12:00 AM' })
    expect(timeZoneLabel('America/Puerto_Rico')).toBe('Puerto Rico')
  })
})
