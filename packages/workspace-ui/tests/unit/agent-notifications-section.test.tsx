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
const {
  createBrowserSettingsProvider,
  normalizeWorkspacePreferences,
  PreferenceSaveOutcomeUnknown,
} = await import('../../src/preferences')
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

function mount(
  options: {
    fail?: boolean
    id?: string
    settings?: import('../../src/platform').WorkspaceSettingsProvider
  } = {}
) {
  let saved: Preferences = defaultWorkspacePreferences
  const patches: Partial<Preferences>[] = []
  const settings = options.settings ?? {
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
    render(
      () => (
        <AgentNotificationsSection
          agent={options.id ? ({ id: options.id, name: options.id } as never) : agent}
          settings={settings}
        />
      ),
      host
    )
  )
  const switchFor = (label: string) =>
    host.querySelector<HTMLElement>(
      `[aria-label="${label}"] input, input[aria-label="${label}"]`
    ) ?? host.querySelector<HTMLElement>(`[aria-label="${label}"]`)
  return { host, patches, saved: () => saved, settings, switchFor }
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

  test('two windows that change different agents keep both', async () => {
    const stored = new Map<string, string>()
    const settings = createBrowserSettingsProvider({
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => void stored.set(key, value),
    })
    const windows = ['agent-1', 'agent-2'].map((id) => mount({ settings, id }))
    for (const { host } of windows)
      await waitFor(() => host.textContent?.includes('Notify me when') ?? false, 'the section')
    const saved = async () => (await settings.load()).agentNotifications
    windows[0]!.switchFor('A task finishes')!.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    windows[1]!.switchFor('A task is ready for review')!.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await saved()).toMatchObject({
      'agent-1': { finished: true },
      'agent-2': { readyForReview: false },
    })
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

  test('a second choice made while the first is saving stays on, whatever the first does', async () => {
    for (const first of ['saved', 'failed'] as const) {
      const requests: { patch: Partial<Preferences>; settle(result: Preferences | Error): void }[] =
        []
      let stored: Preferences = defaultWorkspacePreferences
      const view = mount({
        settings: {
          load: async () => stored,
          save: async (next: Preferences) => next,
          update: (patch: Partial<Preferences>) =>
            new Promise<Preferences>((resolve, reject) =>
              requests.push({
                patch,
                settle: (result) => (result instanceof Error ? reject(result) : resolve(result)),
              })
            ),
        },
      })
      const on = (label: string) => (view.switchFor(label) as HTMLInputElement).checked
      await waitFor(() => view.host.textContent?.includes('Notify me when') ?? false, 'the section')
      view.switchFor('Quiet hours')!.click()
      await waitFor(() => requests.length === 1, 'the first save')
      view.switchFor('A task finishes')!.click()
      await waitFor(() => requests.length === 2, 'the second save')
      if (first === 'saved') {
        stored = normalizeWorkspacePreferences({ ...stored, ...requests[0]!.patch })
        requests[0]!.settle(stored)
      } else requests[0]!.settle(new Error('disk full'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect([first, on('A task finishes')]).toEqual([first, true])
      stored = normalizeWorkspacePreferences({ ...stored, ...requests[1]!.patch })
      requests[1]!.settle(stored)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect([first, on('A task finishes')]).toEqual([first, true])
      expect([first, on('Quiet hours')]).toEqual([first, first === 'saved'])
      for (const dispose of disposers.splice(0)) dispose()
      document.body.innerHTML = ''
    }
  })

  test('a save with an unknown outcome shows what this computer has stored', async () => {
    let stored: Preferences = defaultWorkspacePreferences
    const view = mount({
      settings: {
        load: async () => stored,
        save: async (next: Preferences) => next,
        update: async (patch: Partial<Preferences>) => {
          stored = normalizeWorkspacePreferences({ ...stored, ...patch })
          throw new PreferenceSaveOutcomeUnknown()
        },
      },
    })
    await waitFor(() => view.host.textContent?.includes('Notify me when') ?? false, 'the section')
    view.switchFor('Quiet hours')!.click()
    await waitFor(() => recordedTitles().length > 0, 'the toast')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((view.switchFor('Quiet hours') as HTMLInputElement).checked).toBe(true)
  })

  test('a first load that fails offers another try, which shows the choices', async () => {
    let online = false
    const view = mount({
      settings: {
        load: async () => {
          if (!online) throw new Error('offline')
          return defaultWorkspacePreferences
        },
        save: async (next: Preferences) => next,
      },
    })
    const retry = () =>
      [...view.host.querySelectorAll('button')].find((item) => item.textContent === 'Try again')
    await waitFor(() => retry() !== undefined, 'Try again')
    expect(recordedTitles()).toEqual(['Couldn’t load notifications. Try again.'])
    expect(view.host.querySelector('[role="status"]')).toBeNull()
    retry()!.click()
    await waitFor(() => recordedTitles().length === 2 && retry() !== undefined, 'a second failure')
    online = true
    retry()!.click()
    await waitFor(() => view.host.textContent?.includes('Notify me when') ?? false, 'the section')
    expect(retry()).toBeUndefined()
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
    retry()!.focus()
    retry()!.click()
    await waitFor(() => host.textContent?.includes('Notify me when') ?? false, 'the section')
    // Try again went away with focus on it: the settings take it.
    await waitFor(() => host.contains(document.activeElement), 'focus')
  })

  test('offers every half hour and names a zone by its city', () => {
    expect(QUIET_HOUR_OPTIONS).toHaveLength(48)
    expect(QUIET_HOUR_OPTIONS.find((option) => option.value === '22:00')?.label).toBe('10:00 PM')
    expect(QUIET_HOUR_OPTIONS[0]).toEqual({ value: '00:00', label: '12:00 AM' })
    expect(timeZoneLabel('America/Puerto_Rico')).toBe('Puerto Rico')
  })
})
