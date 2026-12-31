import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const {
  default: UsageLimitsSection,
  UsageLimitsPane,
  usageConnectedElsewhere,
  usageLimitOtherModels,
  usageLimitSummary,
} = await import('../../src/usage-limits-pane')
type Account = import('../../src/platform').UsageLimitAccount
type MachineUsage = import('../../src/platform').MachineUsage

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const account = (overrides: Partial<Account>): Account => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Claude Code sign-in',
  detected: true,
  connected: false,
  needsConsent: true,
  acceptsKey: false,
  hasKey: false,
  state: 'off',
  windows: [],
  ...overrides,
})

test('the summary names the plan and what each window has left, or why there is nothing', () => {
  expect(
    usageLimitSummary(
      account({
        state: 'ok',
        plan: 'Max',
        windows: [
          { id: '5h', label: '5-hour', usedPercent: 25 },
          { id: 'week', label: 'Week', usedPercent: 60 },
        ],
      })
    )
  ).toBe('Max · Week 40% left · 5-hour 75% left')
  expect(
    usageLimitSummary(account({ state: 'expired', message: 'Open Claude Code to renew' }))
  ).toBe('Open Claude Code to renew')
  // A failed read keeps the last figures, then says why.
  expect(
    usageLimitSummary(
      account({
        state: 'expired',
        stale: true,
        plan: 'Pro',
        message: 'Sign-in expired',
        windows: [{ id: 'week', label: 'Week', usedPercent: 30 }],
      })
    )
  ).toBe('Pro · Week 70% left · Sign-in expired')
})

test('Antigravity shows its 5-hour and week first, and Claude/GPT on a second line', async () => {
  const antigravity = account({
    provider: 'antigravity',
    label: 'Antigravity',
    source: 'Antigravity CLI',
    connected: true,
    state: 'ok',
    windows: [
      { id: 'gemini-5h', label: '5-hour', usedPercent: 10 },
      { id: 'gemini-weekly', label: 'Week', usedPercent: 60 },
      { id: '3p-5h', label: 'Claude/GPT 5-hour', usedPercent: 100, modelFamily: 'claude/gpt' },
      { id: '3p-weekly', label: 'Claude/GPT Week', usedPercent: 30, modelFamily: 'claude/gpt' },
    ],
  })
  // Used-up Claude/GPT limits stop those models, not Antigravity's own.
  expect(usageLimitSummary(antigravity)).toBe('5-hour 90% left · Week 40% left')
  expect(usageLimitOtherModels(antigravity)).toBe(
    'Claude/GPT 5-hour 0% left · Claude/GPT Week 70% left'
  )
  expect(usageLimitOtherModels({ ...antigravity, state: 'off' })).toBeUndefined()
  // Alone, they are the row's first line and are not said twice.
  const alone = { ...antigravity, windows: antigravity.windows.slice(2) }
  expect(usageLimitSummary(alone)).toBe('Claude/GPT 5-hour 0% left · Claude/GPT Week 70% left')
  expect(usageLimitOtherModels(alone)).toBeUndefined()
  // Claude's own Opus week stays on Claude's one line.
  expect(
    usageLimitOtherModels(
      account({
        state: 'ok',
        windows: [
          { id: '5h', label: '5-hour', usedPercent: 1 },
          { id: 'week-opus', label: 'Opus week', usedPercent: 2, modelFamily: 'opus' },
        ],
      })
    )
  ).toBeUndefined()
  dispose = render(
    () => (
      <UsageLimitsPane
        service={{ read: async () => [antigravity], connect: async () => [antigravity] }}
      />
    ),
    document.body
  )
  await settle()
  expect(document.querySelector('[data-slot="usage-limit-other-models"]')?.textContent).toBe(
    'Claude/GPT 5-hour 0% left · Claude/GPT Week 70% left'
  )
})

test('the row bar shows the same tightest window Home shows, and the line leads with it', async () => {
  const chatgpt = account({
    provider: 'codex',
    label: 'ChatGPT',
    source: 'Codex sign-in',
    connected: true,
    needsConsent: false,
    state: 'ok',
    plan: 'Plus',
    windows: [
      { id: '5-hour', label: '5-hour', usedPercent: 52 },
      { id: 'week', label: 'Week', usedPercent: 99 },
    ],
  })
  expect(usageLimitSummary(chatgpt)).toBe('Plus · Week 1% left · 5-hour 48% left')
  dispose = render(
    () => (
      <UsageLimitsPane service={{ read: async () => [chatgpt], connect: async () => [chatgpt] }} />
    ),
    document.body
  )
  await settle()
  const bar = document.querySelector('[aria-label="ChatGPT Week left"]')
  expect(bar).not.toBeNull()
  expect(document.querySelector('[aria-label="ChatGPT 5-hour left"]')).toBeNull()
})

const buttons = () => [...document.querySelectorAll('button')]

test('Claude connects with one click; OpenCode takes a pasted key', async () => {
  const calls: unknown[][] = []
  let accounts: readonly Account[] = [
    account({}),
    account({
      provider: 'opencode',
      label: 'OpenCode Go',
      source: 'OpenCode sign-in',
      detected: false,
      needsConsent: false,
      acceptsKey: true,
      state: 'missing',
      message: 'Add an OpenCode key',
    }),
  ]
  const service = {
    read: async () => accounts,
    connect: async (provider: Account['provider'], connected: boolean, key?: string | null) => {
      calls.push([provider, connected, key])
      accounts = accounts.map((entry) =>
        entry.provider === provider
          ? {
              ...entry,
              connected,
              detected: true,
              state: 'ok' as const,
              hasKey: key ? true : entry.hasKey,
            }
          : entry
      )
      return accounts
    },
  }
  dispose = render(() => <UsageLimitsPane service={service} />, document.body)
  await settle()
  const connect = buttons().find((button) => button.textContent === 'Connect')!
  connect.focus()
  connect.click()
  await settle()
  expect(calls[0]).toEqual(['claude', true, undefined])
  // The switch takes the button's place, and the focus with it; turning it off brings the button back.
  const shown = document.querySelector<HTMLInputElement>('input[aria-label="Show Claude on Home"]')!
  expect(document.activeElement === shown).toBe(true)
  shown.click()
  expect(shown.disabled).toBe(false)
  await settle()
  expect(calls.pop()).toEqual(['claude', false, undefined])
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Connect: Claude')

  buttons()
    .find((button) => button.textContent === 'Add key')!
    .click()
  await settle()
  // The buttons say which account they act on, and Cancel gives the focus back to its opener.
  expect(
    document.querySelector('[aria-label="Add key: OpenCode Go"]')?.getAttribute('aria-expanded')
  ).toBe('true')
  buttons()
    .find((button) => button.textContent === 'Cancel')!
    .click()
  await settle()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Add key: OpenCode Go')
  ;(document.activeElement as HTMLElement).click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="OpenCode API key"]')!
  input.value = 'oc-123'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  input.form!.requestSubmit()
  await settle()
  expect(calls[1]).toEqual(['opencode', true, 'oc-123'])
})

test('an expired sign-in shows one button that has the tool renew it, then the new reading', async () => {
  const renewed: string[] = []
  let accounts: readonly Account[] = [
    account({
      connected: true,
      needsConsent: false,
      state: 'expired',
      renew: 'renew',
      message: 'Sign-in expired',
    }),
    account({
      provider: 'codex',
      label: 'ChatGPT',
      source: 'Codex sign-in',
      detected: false,
      needsConsent: false,
      state: 'missing',
      renew: 'sign_in',
    }),
  ]
  const service = {
    read: async () => accounts,
    connect: async () => accounts,
    renew: async (provider: Account['provider']) => {
      renewed.push(provider)
      accounts = accounts.map((entry) =>
        entry.provider === provider
          ? { ...entry, state: 'ok' as const, renew: undefined, windows: [] }
          : entry
      )
      return accounts
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <UsageLimitsPane service={service} />, host)
  await settle()
  const renew = buttons().find((button) => button.textContent?.includes('Renew sign-in'))!
  expect(buttons().some((button) => button.textContent?.trim() === 'Sign in')).toBe(true)
  // The codex row offers Sign in instead of a "Not signed in" caption.
  expect(document.body.textContent).not.toContain('Not signed in')
  renew.click()
  await settle()
  expect(renewed).toEqual(['claude'])
  expect(buttons().some((button) => button.textContent?.includes('Renew sign-in'))).toBe(false)
})

const buttonNamed = (text: string) => buttons().find((entry) => entry.textContent?.trim() === text)

test('a sign-in left open in the browser can be cancelled', async () => {
  let ended: (() => void) | undefined
  const accounts = [account({ needsConsent: false, state: 'missing', renew: 'sign_in' })]
  const cancelled: string[] = []
  const service = {
    read: async () => accounts,
    connect: async () => accounts,
    renew: () =>
      new Promise<readonly Account[]>((resolve) => {
        ended = () => resolve(accounts)
      }),
    cancelRenew: async (provider: Account['provider']) => {
      cancelled.push(provider)
      ended?.()
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <UsageLimitsPane service={service} />, host)
  await settle()
  buttonNamed('Sign in')!.click()
  await settle()
  buttonNamed('Cancel sign-in')!.click()
  await settle()
  expect(cancelled).toEqual(['claude'])
  expect(buttonNamed('Sign in')).toBeDefined()
})

const missing = (provider: Account['provider'], label: string, acceptsKey = false) =>
  account({
    provider,
    label,
    detected: false,
    needsConsent: false,
    acceptsKey,
    state: 'missing',
    renew: 'sign_in',
    message: 'Not read in this profile',
  })

test('a provider whose tool is signed in never reads "Not signed in"', async () => {
  const connectedElsewhere = usageConnectedElsewhere([
    { harnessId: 'claude-code', displayName: 'Claude Code', accountHosts: [], auth: 'ready' },
    { harnessId: 'codex', displayName: 'Codex', accountHosts: [], auth: 'ready' },
    { harnessId: 'cursor', displayName: 'Cursor', accountHosts: [], auth: 'ready' },
    { harnessId: 'opencode', displayName: 'OpenCode', accountHosts: [], auth: 'ready' },
  ])
  // Cursor's harness says nothing about a usage row. Discovery only knows that OpenCode has run,
  // which is no sign-in.
  expect([...connectedElsewhere].toSorted()).toEqual(['claude', 'codex'])
  const accounts = [
    missing('claude', 'Claude'),
    missing('codex', 'ChatGPT'),
    missing('grok', 'Grok Build'),
    missing('opencode', 'OpenCode Go', true),
  ].map((entry) =>
    entry.provider === 'grok' || entry.provider === 'opencode'
      ? { ...entry, renew: undefined }
      : entry
  )
  expect(usageLimitSummary(accounts[0]!, connectedElsewhere)).toBe('No usage limits read')
  const service = {
    read: async () => accounts,
    connect: async () => accounts,
    renew: async () => accounts,
  }
  dispose = render(
    () => <UsageLimitsPane service={service} connectedElsewhere={connectedElsewhere} />,
    document.body
  )
  await settle()
  const connected = [...document.querySelectorAll('[data-usage-connected]')].map((node) =>
    node.getAttribute('data-usage-connected')
  )
  expect(connected).toEqual(['claude', 'codex'])
  const openCode = document.querySelector('[data-usage-row="opencode"]')!
  expect(openCode.textContent).not.toContain('Connected')
  expect(openCode.querySelector('button')!.textContent).toBe('Add key')
  // Only Grok Build, which nothing shows as connected, says it is not signed in; no row offers a
  // sign-in that Providers already has.
  const notSignedIn = [...document.querySelectorAll('[data-slot="usage-limit-row"]')].filter(
    (row) => row.textContent?.includes('Not signed in')
  )
  expect(notSignedIn.map((row) => row.getAttribute('data-provider'))).toEqual(['grok'])
  expect(document.querySelector('[data-usage-renew]')).toBeNull()
})

test('a tool that is not installed links to its download, in place of "Not signed in"', async () => {
  const url = 'https://grok.com/product/build'
  const rows = [
    {
      ...missing('grok', 'Grok Build'),
      renew: undefined,
      message: 'Install Grok Build to sign in',
      installUrl: url,
    },
  ]
  const service = { read: async () => rows, connect: async () => rows, renew: async () => rows }
  dispose = render(() => <UsageLimitsPane service={service} />, document.body)
  await settle()
  const row = document.querySelector('[data-usage-row="grok"]')!
  expect(row.textContent).toContain('Install Grok Build to sign in')
  expect(row.textContent).not.toContain('Not signed in')
  const link = row.querySelector('a')!
  expect(link.getAttribute('href')).toBe(url)
  expect(link.getAttribute('aria-label')).toBe('Install Grok Build')
  expect(row.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 1024 1024')
})

const signedOutCodex = (overrides: Partial<Account>) =>
  account({
    provider: 'codex',
    label: 'ChatGPT',
    detected: false,
    state: 'missing',
    message: 'Install Codex to sign in',
    ...overrides,
  })
const codexRow = () => document.querySelector('[data-usage-row="codex"]')!

test('a signed-out tool is signed in to from its row, and one installed meanwhile shows on return', async () => {
  let rows = [signedOutCodex({})]
  const renewed: string[] = []
  dispose = render(
    () => (
      <UsageLimitsSection
        usageLimits={{
          read: async () => rows,
          connect: async () => rows,
          renew: async (provider) => {
            renewed.push(provider)
            rows = [
              signedOutCodex({ detected: true, connected: true, needsConsent: false, state: 'ok' }),
            ]
            return rows
          },
        }}
      />
    ),
    document.body
  )
  await settle()
  expect(document.body.textContent).not.toContain('Subscriptions')
  expect(codexRow().textContent).toContain('Install Codex to sign in')
  expect(codexRow().querySelector('button')).toBeNull()

  rows = [signedOutCodex({ message: 'Sign in to Codex with ChatGPT', renew: 'sign_in' })]
  window.dispatchEvent(new Event('focus'))
  await settle()
  codexRow().querySelector<HTMLButtonElement>('[data-usage-renew]')!.click()
  await settle()
  expect(renewed).toEqual(['codex'])
  expect(codexRow().querySelector('[data-usage-renew]')).toBeNull()
  expect(codexRow().querySelector('[role="switch"]')).not.toBeNull()
})

test('a browser says where providers are managed', () => {
  dispose = render(() => <UsageLimitsSection />, document.body)
  expect(document.body.textContent).toContain('Manage providers in ADEA Desktop.')
})

test('an isolated account row names its profile, its source and freshness, and is counted once', async () => {
  const { usageLimitDetail } = await import('../../src/usage-limits-pane')
  const now = Date.parse('2026-12-15T12:00:00Z')
  const work = account({
    state: 'ok',
    connected: true,
    profileId: 'p1',
    profileLabel: 'Work',
    basis: 'provider',
    fetchedAt: '2026-12-15T11:55:00Z',
    windows: [{ id: '5h', label: '5-hour', usedPercent: 50, resetsAt: '2026-12-15T14:00:00Z' }],
  })
  expect(usageLimitDetail(work, now)).toContain('5-hour resets')
  expect(usageLimitDetail(work, now)).toContain('Read 5 min ago · Reported by Claude')
  expect(usageLimitSummary({ ...work, sameAccountAs: 'Claude' })).toBe(
    'Same account as Claude · counted once'
  )
  expect(usageLimitDetail({ ...work, sameAccountAs: 'Claude' }, now)).toBeUndefined()

  const toggled: Array<[string, boolean, string | undefined]> = []
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <UsageLimitsPane
        service={{
          read: async () => [account({ state: 'ok', connected: true, needsConsent: false }), work],
          connect: async (provider, connected, _key, profileId) => {
            toggled.push([provider, connected, profileId])
            return [work]
          },
        }}
      />
    ),
    container
  )
  await settle()
  const row = container.querySelector('[data-profile-id="p1"]')!
  expect(row.textContent).toContain('Claude · Work')
  const toggle = row.querySelector<HTMLElement>('[role="switch"], input[type="checkbox"]')!
  toggle.click()
  await settle()
  expect(toggled).toEqual([['claude', false, 'p1']])
})

test('a used-up window says the account is limited and until when; no window is unknown (adea#403)', async () => {
  const { usageLimitDetail, usageLimitReached } = await import('../../src/usage-limits-pane')
  const now = Date.parse('2026-12-15T12:00:00Z')
  const limited = account({
    state: 'ok',
    connected: true,
    plan: 'Max',
    basis: 'provider',
    fetchedAt: '2026-12-15T11:58:00Z',
    windows: [
      { id: '5h', label: '5-hour', usedPercent: 100, resetsAt: '2026-12-15T14:00:00Z' },
      { id: 'week', label: 'Week', usedPercent: 40, resetsAt: '2026-12-18T09:00:00Z' },
    ],
  })
  expect(usageLimitReached(limited, now)).toEqual({ until: '2026-12-15T14:00:00Z' })
  expect(usageLimitSummary(limited, undefined, now)).toStartWith('Max · Limit reached · ')
  expect(usageLimitDetail(limited, now)).toStartWith('Limited until ')
  expect(usageLimitDetail(limited, now)).toContain('Read 2 min ago · Reported by Claude')
  // A reset that already passed is not a limit now.
  expect(usageLimitReached(limited, Date.parse('2026-12-15T15:00:00Z'))).toBeUndefined()
  // Used up with no reset reported: limited, for a time nobody said.
  const noReset = account({
    ...limited,
    windows: [{ id: '5h', label: '5-hour', usedPercent: 100 }],
  })
  expect(usageLimitDetail(noReset, now)).toStartWith('Limited, no reset time reported')
  // Read, but nothing reported: unknown, never shown as unlimited.
  expect(usageLimitSummary(account({ state: 'ok', connected: true, plan: 'Pro' }))).toBe(
    'Pro · No limits reported'
  )
  // An isolated account whose own ids could not be read says so, and is never merged.
  expect(
    usageLimitDetail(
      account({ ...limited, profileId: 'p1', profileLabel: 'Work', identity: 'unverified' }),
      now
    )
  ).toEndWith('Account not verified')
})

test('other machines list their own accounts; one verified account on two shows once (adea#403)', async () => {
  const key = 'c'.repeat(32)
  const here = account({
    connected: true,
    needsConsent: false,
    state: 'ok',
    windows: [{ id: '5h', label: '5-hour', usedPercent: 10 }],
    identity: 'verified',
    accountKey: key,
  })
  const there = (overrides: Partial<Account>) =>
    account({ connected: true, needsConsent: false, state: 'ok', source: '', ...overrides })
  const machines: readonly MachineUsage[] = [
    {
      machineId: 'studio',
      name: 'Studio',
      status: 'current',
      observedAt: new Date().toISOString(),
      accounts: [
        there({
          windows: [{ id: '5h', label: '5-hour', usedPercent: 50 }],
          identity: 'verified',
          accountKey: key,
        }),
        there({
          provider: 'codex',
          label: 'ChatGPT',
          windows: [{ id: 'week', label: 'Week', usedPercent: 30 }],
          identity: 'unverified',
        }),
      ],
    },
    { machineId: 'old', name: 'Old laptop', status: 'unsupported', accounts: [] },
  ]
  let asked = 0
  dispose = render(
    () => (
      <UsageLimitsPane
        service={{
          read: async () => [here],
          connect: async () => [here],
          machines: async () => {
            asked += 1
            return machines
          },
        }}
      />
    ),
    document.body
  )
  await settle()
  expect(asked).toBe(1)
  const rows = [...document.querySelectorAll('[data-slot="usage-limit-row"]')]
  // Claude here (with Studio named), then ChatGPT on Studio; Studio's Claude is folded in.
  expect(rows.map((row) => row.getAttribute('data-provider'))).toEqual(['claude', 'codex'])
  expect(rows[0]?.textContent).toContain('Also on Studio')
  expect(rows[0]?.textContent).toContain('5-hour 90% left')
  expect(rows[1]?.getAttribute('data-machine-id')).toBe('studio')
  expect(rows[1]?.textContent).toContain('Week 70% left')
  // Nothing on another machine's row changes it.
  expect(rows[1]?.querySelector('button, [role="switch"], input')).toBeNull()
  const headers = [...document.querySelectorAll('[data-slot="usage-limit-machine"]')]
  expect(headers.map((header) => header.textContent)).toEqual([
    'On StudioRead just now · One account counted above',
    'On Old laptopUpdate ADEA there to see its usage limits',
  ])
})

test('a model family at its limit does not say the whole account is limited', async () => {
  const { usageLimitDetail, usageLimitReached } = await import('../../src/usage-limits-pane')
  const now = Date.parse('2026-12-15T12:00:00Z')
  const opus = {
    id: 'week-opus',
    label: 'Opus week',
    usedPercent: 100,
    resetsAt: '2026-12-18T09:00:00Z',
    modelFamily: 'opus',
  }
  const session = { id: '5h', label: '5-hour', usedPercent: 40, resetsAt: '2026-12-15T14:00:00Z' }
  const row = account({ state: 'ok', connected: true, windows: [session, opus] })
  expect(usageLimitReached(row, now)).toBeUndefined()
  expect(usageLimitSummary(row, undefined, now)).toBe('Opus week 0% left · 5-hour 60% left')
  expect(usageLimitDetail(row, now)).toStartWith('Opus week resets ')
  // With the session used up too, the account is limited until the session resets, not Opus's week.
  const both = account({ ...row, windows: [{ ...session, usedPercent: 100 }, opus] })
  expect(usageLimitReached(both, now)).toEqual({ until: '2026-12-15T14:00:00Z' })
})

test('turning a row off keeps keyboard focus on its switch', async () => {
  let accounts: readonly Account[] = [
    account({ state: 'ok', connected: true, needsConsent: false }),
    account({
      provider: 'codex',
      label: 'ChatGPT',
      state: 'ok',
      connected: true,
      needsConsent: false,
    }),
  ]
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <UsageLimitsPane
        service={{
          read: async () => accounts,
          connect: async (provider, connected) => {
            // The host answers with every row read afresh.
            accounts = accounts.map((entry) =>
              entry.provider === provider ? { ...entry, connected } : { ...entry }
            )
            return accounts
          },
        }}
      />
    ),
    container
  )
  await settle()
  const toggle = container.querySelector<HTMLInputElement>('[aria-label="Show ChatGPT on Home"]')!
  toggle.focus()
  toggle.click()
  await settle()
  expect(accounts[1]!.connected).toBe(false)
  expect(toggle.isConnected).toBe(true)
  expect(document.activeElement).toBe(toggle)
  expect(toggle.checked).toBe(false)
})

test('a reset a week or more away is named by its date, a nearer one by its weekday', async () => {
  const { usageLimitDetail } = await import('../../src/usage-limits-pane')
  const now = Date.parse('2026-12-01T12:00:00Z')
  const row = (resetsAt: string) =>
    usageLimitDetail(
      account({
        state: 'ok',
        windows: [{ id: 'month', label: 'Month', usedPercent: 5, resetsAt }],
      }),
      now
    )
  expect(row('2026-12-25T12:00:00Z')).toContain('25')
  expect(row('2026-12-25T12:00:00Z')).not.toContain('Fri')
  expect(row('2026-12-04T12:00:00Z')).toContain('Fri')
})

test('a balance says how old it is, as windows do', async () => {
  const { usageLimitDetail } = await import('../../src/usage-limits-pane')
  const now = Date.parse('2026-12-15T12:00:00Z')
  const deepseek = account({
    provider: 'deepseek',
    label: 'DeepSeek',
    state: 'error',
    stale: true,
    message: "Couldn't reach the provider",
    basis: 'provider',
    fetchedAt: '2026-12-12T12:00:00Z',
    balance: { remaining: 4, currency: 'USD' },
  })
  expect(usageLimitDetail(deepseek, now)).toBe('Read 3 days ago · Reported by DeepSeek')
  // Nothing read: no age for nothing.
  expect(
    usageLimitDetail({ ...deepseek, balance: undefined, stale: undefined }, now)
  ).toBeUndefined()
})

const row = (usedPercent: number) =>
  account({
    state: 'ok',
    connected: true,
    needsConsent: false,
    windows: [{ id: 'week', label: 'Week', usedPercent }],
  })

test('opening the pane replaces an old cached reading once the new one arrives', async () => {
  const refreshed = Promise.withResolvers<readonly Account[]>()
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <UsageLimitsPane
        service={{
          // As the host does: a due reading is answered from the cache unless a refresh waits for it.
          read: (options) => (options?.refresh ? refreshed.promise : Promise.resolve([row(90)])),
          connect: async () => [{ ...row(0), connected: false, state: 'off' }],
        }}
      />
    ),
    container
  )
  await settle()
  expect(container.textContent).toContain('Week 10% left')
  refreshed.resolve([row(20)])
  await settle()
  expect(container.textContent).toContain('Week 80% left')
})

test('a late refresh never undoes a change made meanwhile', async () => {
  const refreshed = Promise.withResolvers<readonly Account[]>()
  const on = account({ state: 'ok', connected: true, needsConsent: false })
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(
    () => (
      <UsageLimitsPane
        service={{
          read: (options) => (options?.refresh ? refreshed.promise : Promise.resolve([on])),
          connect: async () => [{ ...on, connected: false, state: 'off' }],
        }}
      />
    ),
    container
  )
  await settle()
  const toggle = container.querySelector<HTMLInputElement>('[aria-label="Show Claude on Home"]')!
  toggle.click()
  await settle()
  refreshed.resolve([on])
  await settle()
  expect(toggle.checked).toBe(false)
})

/** A promise that the test answers. */
function answer<T>() {
  let give!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    give = resolve
  })
  return { promise, give }
}

const inPane = (service: Parameters<typeof UsageLimitsPane>[0]['service']) => {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <UsageLimitsPane service={service} />, host)
  return host
}

test('saving one key leaves the key being typed for another provider alone', async () => {
  const keyed = (provider: Account['provider'], label: string) =>
    account({
      provider,
      label,
      detected: false,
      needsConsent: false,
      acceptsKey: true,
      state: 'missing',
    })
  const accounts = [keyed('deepseek', 'DeepSeek'), keyed('kilo', 'Kilo')]
  const saved = answer<readonly Account[]>()
  const host = inPane({ read: async () => accounts, connect: () => saved.promise })
  await settle()
  const open = async (index: number) => {
    const add = buttons().filter((button) => button.textContent === 'Add key')
    add[index]!.click()
    await settle()
  }
  const type = async (label: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    return input
  }
  await open(0)
  ;(await type('DeepSeek API key', 'ds')).form!.requestSubmit()
  await settle()
  await open(1)
  await type('Kilo API key', 'half a k')
  saved.give(accounts)
  await settle()
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Kilo API key"]')?.value).toBe(
    'half a k'
  )
})

const claudeAndCodex = (claude: boolean, codex: boolean): readonly Account[] => [
  account({ needsConsent: false, connected: claude }),
  account({
    provider: 'codex',
    label: 'ChatGPT',
    source: 'Codex sign-in',
    needsConsent: false,
    connected: codex,
  }),
]

test('turning two providers on in a row keeps both on, whichever answer lands last', async () => {
  const replies = { claude: answer<readonly Account[]>(), codex: answer<readonly Account[]>() }
  let saved = claudeAndCodex(false, false)
  const host = inPane({
    read: async () => saved,
    connect: (provider) => replies[provider as 'claude' | 'codex'].promise,
  })
  await settle()
  const toggle = (label: string) =>
    host.querySelector<HTMLInputElement>(`input[aria-label="Show ${label} on Home"]`)!
  toggle('Claude').click()
  toggle('ChatGPT').click()
  saved = claudeAndCodex(true, true)
  await settle()
  // Claude's answer was worked out before ChatGPT was turned on, and arrives after it.
  replies.codex.give(claudeAndCodex(true, true))
  await settle()
  replies.claude.give(claudeAndCodex(true, false))
  await settle()
  expect(toggle('Claude').checked).toBe(true)
  expect(toggle('ChatGPT').checked).toBe(true)
})

test('the age of figures that did not change moves while the pane is open', async () => {
  const fetchedAt = '2026-12-31T10:00:00.000Z'
  jest.useFakeTimers()
  jest.setSystemTime(Date.parse(fetchedAt))
  const { flush } = await import('solid-js')
  const land = async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
    flush()
  }
  try {
    // The host answers from its last good read, as fresh objects with the same figures.
    const rows = () => [
      account({
        state: 'ok',
        connected: true,
        fetchedAt,
        windows: [{ id: 'week', label: 'Week', usedPercent: 60 }],
      }),
    ]
    const other = (): MachineUsage[] => [
      {
        machineId: 'm-2',
        name: 'Desk',
        status: 'current',
        observedAt: fetchedAt,
        accounts: [
          account({
            provider: 'codex',
            label: 'ChatGPT',
            state: 'ok',
            connected: true,
            fetchedAt,
            windows: [{ id: 'week', label: 'Week', usedPercent: 10 }],
          }),
        ],
      } as MachineUsage,
    ]
    const service = { read: async () => rows(), machines: async () => other() }
    const host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <UsageLimitsPane service={service as never} />, host)
    await land()
    const shown = host.querySelector('[data-usage-row="claude"]')!
    expect(shown.textContent).toContain('just now')
    expect(host.querySelector('[data-slot="usage-limit-machine"]')?.textContent).toContain(
      'Read just now'
    )

    jest.setSystemTime(Date.parse(fetchedAt) + 2 * 3_600_000)
    jest.advanceTimersByTime(15_000)
    window.dispatchEvent(new Event('focus'))
    await land()
    expect(shown.textContent).toContain('2 h ago')
    expect(host.querySelector('[data-slot="usage-limit-machine"]')?.textContent).toContain(
      'Read 2 h ago'
    )
    // The same row, not a new one.
    expect(host.querySelector('[data-usage-row="claude"]')).toBe(shown)
  } finally {
    dispose?.()
    dispose = undefined
    jest.useRealTimers()
  }
})
