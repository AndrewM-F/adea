import { describe, expect, test } from 'bun:test'
import {
  homeGaugeColumns,
  HOME_REMINDER_TIMES,
  homeReminderAt,
  homeReminderDue,
  homeReminderTime,
  homeReminderDueLabel,
  homeGaugeLabel,
  homeGaugeRows,
  homeUsageSections,
  isDarkHomeColor,
  balanceHomeLayout,
  defaultHomeLayout,
  defaultHomeLayout3,
  defaultHomeSettings,
  homeColumnCount,
  homeDisplayColumns,
  moveHomeWidget,
  normalizeHomeLayout,
  stepHomeWidget,
  formatHomeClock,
  homeGreeting,
  homeLayoutFor,
  homeWidgetShown,
  normalizeHomeSettings,
  readHomeSettings,
  resolveHomeBackground,
  rotationSlot,
  writeHomeSettings,
  HOME_SETTINGS_STORAGE_KEY,
} from '../../src/home-settings'

const context = (theme: 'dark' | 'light', hasUpload = false) => ({
  theme,
  now: new Date(2026, 10, 13, 14, 20),
  launchSeed: 7,
  hasUpload,
})

describe('home settings', () => {
  test("defaults to the theme's color, with each theme's first scene ready, dimmed 20%", () => {
    expect(defaultHomeSettings.background).toBe('color')
    expect(defaultHomeSettings.color).toBe('theme')
    expect(defaultHomeSettings.backgroundChosen).toBe(false)
    expect('columns' in defaultHomeSettings).toBe(false)
    expect(resolveHomeBackground(defaultHomeSettings, context('dark'))).toEqual({
      kind: 'color',
      swatch: 'bg-background',
    })
    expect(resolveHomeBackground(defaultHomeSettings, context('light'))).toEqual({
      kind: 'color',
      swatch: 'bg-background',
    })
    expect(defaultHomeSettings.catalog).toEqual({ dark: 'rainy-studio', light: 'koi-garden' })
    expect(defaultHomeSettings.dim).toBe(20)
  })

  test('keeps good fields when one is bad, and clamps dim', () => {
    const settings = normalizeHomeSettings({
      version: 1,
      background: 'nonsense',
      dim: 400,
      clock: '12h',
      widgets: { tasks: true, running: 'yes' },
      catalog: { dark: 'missing', light: 'seaside-balcony' },
    })
    expect(settings.background).toBe('color')
    expect(settings.dim).toBe(80)
    expect(settings.clock).toBe('12h')
    expect(settings.widgets.tasks).toBe(true)
    // A bad choice is dropped, so the widget's own default applies.
    expect(settings.widgets.running).toBeUndefined()
    expect(homeWidgetShown(settings, { id: 'running', defaultShown: true })).toBe(true)
    expect(homeWidgetShown(settings, { id: 'recent' })).toBe(false)
    expect(settings.catalog).toEqual({ dark: 'rainy-studio', light: 'seaside-balcony' })
  })

  test('a scene never counts for the other theme', () => {
    const settings = normalizeHomeSettings({
      version: 1,
      catalog: { dark: 'koi-garden', light: 'moonlit-harbor' },
    })
    expect(settings.catalog).toEqual(defaultHomeSettings.catalog)
  })

  test('a record from before per-theme scenes keeps its pick as the dark scene', () => {
    expect(normalizeHomeSettings({ version: 1, catalogId: 'moonlit-harbor' }).catalog).toEqual({
      dark: 'moonlit-harbor',
      light: 'koi-garden',
    })
  })

  test('a stored default scene from before the choice was recorded reads as unchosen', () => {
    const settings = normalizeHomeSettings({
      version: 1,
      background: 'catalog',
      catalog: { dark: 'rainy-studio', light: 'koi-garden' },
      clock: '12h',
    })
    expect(settings.background).toBe('color')
    expect(settings.backgroundChosen).toBe(false)
    expect(settings.clock).toBe('12h')
  })

  test('an older record with another scene, rotation, upload or color keeps it as a choice', () => {
    for (const record of [
      { background: 'catalog', catalog: { dark: 'moonlit-harbor', light: 'koi-garden' } },
      { background: 'rotate' },
      { background: 'upload' },
      { background: 'color', color: 'muted' },
    ]) {
      const settings = normalizeHomeSettings({ version: 1, ...record })
      expect(settings.background).toBe(record.background as typeof settings.background)
      expect(settings.backgroundChosen).toBe(true)
    }
  })

  test('a chosen default scene stays chosen, and an unchosen record takes the default', () => {
    const chosen = normalizeHomeSettings({
      version: 1,
      background: 'catalog',
      backgroundChosen: true,
    })
    expect(chosen.background).toBe('catalog')
    expect(chosen.backgroundChosen).toBe(true)
    const unchosen = normalizeHomeSettings({
      version: 1,
      background: 'catalog',
      backgroundChosen: false,
    })
    expect(unchosen.background).toBe('color')
  })

  test('rejects records from another version', () => {
    expect(normalizeHomeSettings({ version: 2, dim: 50 })).toBe(defaultHomeSettings)
  })

  test('round-trips through storage and survives broken storage', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    }
    writeHomeSettings(() => storage, { ...defaultHomeSettings, openOnLaunch: true, dim: 35 })
    expect(readHomeSettings(() => storage)).toMatchObject({ openOnLaunch: true, dim: 35 })
    map.set(HOME_SETTINGS_STORAGE_KEY, '{not json')
    expect(readHomeSettings(() => storage)).toBe(defaultHomeSettings)
    expect(readHomeSettings(() => undefined)).toBe(defaultHomeSettings)
  })

  for (const saved of ['{"version":1,"layout":[["usa', JSON.stringify({ version: 2, dim: 35 })])
    test(`settings Home cannot use (${saved.slice(0, 14)}) are kept beside the next save`, () => {
      const values = new Map([[HOME_SETTINGS_STORAGE_KEY, saved]])
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
      }
      const read = readHomeSettings(() => storage)
      expect(read).toBe(defaultHomeSettings)
      writeHomeSettings(() => storage, { ...read, dim: 0 })
      expect(readHomeSettings(() => storage).dim).toBe(0)
      expect(values.get(`${HOME_SETTINGS_STORAGE_KEY}:quarantine:v1`)).toBe(saved)
    })

  test('settings Home cannot use are not saved over while there is no room for a copy', () => {
    const values = new Map([[HOME_SETTINGS_STORAGE_KEY, '{"version":1,"layout":[["usa']])
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key.includes('quarantine')) throw new Error('full')
        values.set(key, value)
      },
    }
    const read = readHomeSettings(() => storage)
    expect(read).toBe(defaultHomeSettings)
    writeHomeSettings(() => storage, { ...read, dim: 0 })
    expect(values.get(HOME_SETTINGS_STORAGE_KEY)).toBe('{"version":1,"layout":[["usa')
  })
})

const all = () => true
const hideTasks = (id: string) => id !== 'tasks'
const hideTasksAndRecent = (id: string) => id !== 'tasks' && id !== 'recent'

describe('home layout', () => {
  test('defaults to Running, PRs and Usage on the left; Needs you and Reminders on the right', () => {
    expect(defaultHomeSettings.layout[0].slice(0, 3)).toEqual(['running', 'pull-requests', 'usage'])
    expect(defaultHomeSettings.layout[1].slice(0, 2)).toEqual(['needs-you', 'reminders'])
  })

  test('three columns start with Usage and Reminders in the third', () => {
    expect(defaultHomeSettings.layout3).toEqual([
      ['running', 'pull-requests', 'tasks'],
      ['needs-you', 'recent'],
      ['usage', 'reminders'],
    ])
    expect(homeDisplayColumns(defaultHomeSettings.layout3, 1)).toEqual([
      ['running', 'pull-requests', 'tasks', 'needs-you', 'recent', 'usage', 'reminders'],
    ])
  })

  test('draws three columns on a color, two over an image, and fewer on narrow windows', () => {
    expect(homeColumnCount('color', 1440)).toBe(3)
    expect(homeColumnCount('image', 1440)).toBe(2)
    expect(homeColumnCount('color', 1100)).toBe(2)
    expect(homeColumnCount('image', 1100)).toBe(2)
    expect(homeColumnCount('color', 800)).toBe(1)
  })

  test('moves a card before another, or to the end of a column', () => {
    const moved = moveHomeWidget(defaultHomeLayout, 'needs-you', 0, 'usage')
    expect(moved[0]).toEqual(['running', 'pull-requests', 'needs-you', 'usage', 'tasks'])
    expect(moved[1]).toEqual(['reminders', 'recent'])
    expect(moveHomeWidget(defaultHomeLayout, 'running', 1)[1]).toEqual([
      'needs-you',
      'reminders',
      'recent',
      'running',
    ])
    expect(moveHomeWidget(defaultHomeLayout3, 'running', 2)[2]).toEqual([
      'usage',
      'reminders',
      'running',
    ])
  })

  test('in one column a card joins the column of the card it lands before', () => {
    const stacked = moveHomeWidget(defaultHomeLayout3, 'running', 0, 'reminders', true)
    expect(stacked).toEqual([
      ['pull-requests', 'tasks'],
      ['needs-you', 'recent'],
      ['usage', 'running', 'reminders'],
    ])
    expect(moveHomeWidget(defaultHomeLayout3, 'usage', 0, undefined, true)[2]).toEqual([
      'reminders',
      'usage',
    ])
  })

  test('steps over hidden cards and across columns', () => {
    expect(stepHomeWidget(defaultHomeLayout, 'usage', 'up', all)[0].slice(0, 3)).toEqual([
      'running',
      'usage',
      'pull-requests',
    ])
    expect(stepHomeWidget(defaultHomeLayout, 'usage', 'down', hideTasks)).toBe(defaultHomeLayout)
    expect(stepHomeWidget(defaultHomeLayout, 'reminders', 'left', all)[0]).toEqual([
      'running',
      'reminders',
      'pull-requests',
      'usage',
      'tasks',
    ])
    expect(stepHomeWidget(defaultHomeLayout3, 'needs-you', 'right', all)[2]).toEqual([
      'needs-you',
      'usage',
      'reminders',
    ])
    expect(stepHomeWidget(defaultHomeLayout3, 'usage', 'right', all)).toBe(defaultHomeLayout3)
    expect(stepHomeWidget(defaultHomeLayout, 'running', 'right', all, true)).toBe(defaultHomeLayout)
    // Stacked, Needs you steps up past Tasks into the first column's end.
    expect(stepHomeWidget(defaultHomeLayout, 'needs-you', 'up', all, true)[0].slice(-2)).toEqual([
      'needs-you',
      'tasks',
    ])
  })

  test('a stored layout survives, repaired, and Reset restores the default', () => {
    const layout = normalizeHomeLayout([['usage', 'usage', 'Bad id', 7], ['running']])
    expect(layout[0]).toEqual(['usage', 'pull-requests', 'tasks'])
    expect(layout[1]).toEqual(['running', 'needs-you', 'reminders', 'recent'])
    expect(normalizeHomeLayout('nope')).toBe(defaultHomeLayout)
    expect(
      normalizeHomeSettings({ ...defaultHomeSettings, layout: [['tasks'], []] }).layout[0][0]
    ).toBe('tasks')
    const layout3 = normalizeHomeSettings({
      ...defaultHomeSettings,
      layout3: [['usage', 'usage'], ['running'], []],
    }).layout3
    expect(layout3).toEqual([
      ['usage', 'pull-requests', 'tasks'],
      ['running', 'needs-you', 'recent'],
      ['reminders'],
    ])
  })

  test('a record from before three columns', () => {
    // Its two columns still in the default order: three columns start from their default, and an
    // installed app's widget stays in its column.
    const untouched = normalizeHomeSettings({
      version: 1,
      layout: [
        ['running', 'pull-requests', 'usage', 'tasks', 'dev-example-notes-today'],
        ['needs-you', 'reminders', 'recent'],
      ],
    })
    expect(untouched.layout3[0]).toEqual([
      'running',
      'pull-requests',
      'tasks',
      'dev-example-notes-today',
    ])
    expect(untouched.layout3Arranged).toBe(true)
    // Arranged by the person: three columns start from it, and the third fills once.
    const arranged = normalizeHomeSettings({
      version: 1,
      layout: [
        ['needs-you', 'running', 'usage'],
        ['pull-requests', 'reminders'],
      ],
    })
    expect(arranged.layout3Arranged).toBe(false)
    expect(arranged.layout3).toEqual([
      ['needs-you', 'running', 'usage', 'tasks'],
      ['pull-requests', 'reminders', 'recent'],
      [],
    ])
    expect(balanceHomeLayout(arranged.layout3, hideTasksAndRecent)).toEqual([
      ['needs-you', 'running', 'tasks'],
      ['pull-requests', 'reminders', 'recent'],
      ['usage'],
    ])
    expect(normalizeHomeSettings(JSON.parse(JSON.stringify(arranged))).layout3Arranged).toBe(false)
  })

  test('a widget Home does not offer keeps its place; a new one joins its default column', () => {
    const stored = normalizeHomeLayout([
      ['running', 'dev-example-notes-today', 'usage'],
      ['needs-you'],
    ])
    expect(stored[0]).toContain('dev-example-notes-today')
    const offered = [
      { id: 'running' },
      { id: 'usage' },
      { id: 'needs-you' },
      { id: 'dev-example-calendar-week', defaultColumn: 0 as const },
      { id: 'dev-example-weather-now', defaultColumn: 2 as const },
      { id: 'dev-example-mail-inbox' },
    ]
    expect(homeLayoutFor(stored, offered)).toEqual([
      ['running', 'usage', 'dev-example-calendar-week'],
      ['needs-you', 'dev-example-weather-now', 'dev-example-mail-inbox'],
    ])
    expect(homeLayoutFor(defaultHomeLayout3, offered)).toEqual([
      ['running', 'dev-example-calendar-week'],
      ['needs-you', 'dev-example-mail-inbox'],
      ['usage', 'dev-example-weather-now'],
    ])
  })
})

const sub = (id: string, family?: string) => ({ id, family })
const api = (id: string, family?: string) => ({ id, family, kind: 'api_credits' as const })

describe('usage gauges', () => {
  test('lay out two, three or four to a row and wrap past four', () => {
    expect([1, 2, 3, 4, 7].map(homeGaugeColumns)).toEqual([2, 2, 3, 4, 4])
    expect(homeGaugeRows([1, 2, 3, 4, 5, 6])).toEqual([
      [1, 2, 3, 4],
      [5, 6],
    ])
    expect(homeGaugeRows([1, 2, 3])).toEqual([[1, 2, 3]])
  })

  test('splits subscriptions and API credits, aligning matching provider families vertically', () => {
    const claudeSub = { id: 'claude', kind: 'subscription' as const, family: 'claude' }
    const codexSub = { id: 'codex', kind: 'subscription' as const, family: 'codex' }
    const agySub = { id: 'agy', kind: 'subscription' as const, family: 'antigravity' }
    const claudeApi = { id: 'claude-api', kind: 'api_credits' as const, family: 'claude' }
    const deepseekApi = { id: 'deepseek', kind: 'api_credits' as const, family: 'deepseek' }

    const both = homeUsageSections([claudeSub, codexSub, agySub, deepseekApi, claudeApi])
    expect(both.columns).toBe(3)
    expect(both.subscriptions).toEqual([[claudeSub, codexSub, agySub]])
    // Claude API aligns under Claude subscription (col 0); unmatched DeepSeek fills col 1.
    expect(both.apiCredits).toEqual([[claudeApi, deepseekApi, undefined]])

    const subsOnly = homeUsageSections([claudeSub, codexSub])
    expect(subsOnly.subscriptions).toEqual([[claudeSub, codexSub]])
    expect(subsOnly.apiCredits).toEqual([])

    const apiOnly = homeUsageSections([deepseekApi])
    expect(apiOnly.subscriptions).toEqual([])
    expect(apiOnly.apiCredits).toEqual([[deepseekApi]])
  })

  test('credits claim repeated families in order before unmatched cards fill gaps and overflow', () => {
    const first = sub('first', 'same')
    const blank = sub('blank', '')
    const gap = sub('gap')
    const second = sub('second', 'same')
    const last = sub('last', 'other')
    const early = api('early', 'unknown')
    const a = api('a', 'same')
    const b = api('b', 'same')
    const c = api('c', 'same')
    const empty = api('empty', '')
    const missing = api('missing')
    const items = Object.freeze([early, first, a, blank, gap, b, second, c, last, empty, missing])
    const sections = homeUsageSections(items)
    expect(sections.columns).toBe(4)
    expect(sections.subscriptions).toEqual([
      [first, blank, gap, second],
      [last, undefined],
    ])
    expect(sections.apiCredits).toEqual([
      [a, empty, early, b],
      [c, missing],
    ])
    expect(sections.apiCredits[0]![3]).toBe(b)
  })

  test('gauges show a short label: plan or provider plus window, about nine characters', () => {
    expect(homeGaugeLabel('Claude Max · 5-hour')).toBe('Max 5h')
    expect(homeGaugeLabel('Claude Max · week')).toBe('Max week')
    expect(homeGaugeLabel('ChatGPT Plus · weekly')).toBe('ChatGPT wk')
    expect(homeGaugeLabel('OpenCode Go · month')).toBe('OpenCode')
    expect(homeGaugeLabel('Codex · weekly')).toBe('Codex week')
    expect(homeGaugeLabel('Pi credits')).toBe('Pi')
    expect(homeGaugeLabel('Supercalifragilistic')).toHaveLength(10)
  })

  test('the view defaults to rings and a stored bars choice survives', () => {
    expect(defaultHomeSettings.usageView).toBe('gauges')
    expect(normalizeHomeSettings({ version: 1, usageView: 'bars' }).usageView).toBe('bars')
    expect(normalizeHomeSettings({ version: 1, usageView: 'pies' }).usageView).toBe('gauges')
  })
})

const at = (day: number, hour: number) => new Date(2026, 10, day, hour).toISOString()

describe('reminder due dates', () => {
  const now = new Date(2026, 10, 13, 14, 20)
  test('quick choices: today at 17:00 (or an hour on), tomorrow at 09:00', () => {
    expect(new Date(homeReminderDue('today', now)).getHours()).toBe(17)
    const late = new Date(2026, 10, 13, 18, 0)
    expect(new Date(homeReminderDue('today', late)).getTime() - late.getTime()).toBe(3_600_000)
    const tomorrow = new Date(homeReminderDue('tomorrow', now))
    expect([tomorrow.getDate(), tomorrow.getHours()]).toEqual([14, 9])
  })

  test('Today stays today in the last hour of the day', () => {
    const due = new Date(homeReminderDue('today', new Date(2026, 5, 10, 23, 30)))
    expect(due).toEqual(new Date(2026, 5, 10, 23, 59))
  })

  test('labels read Today, Tomorrow, a weekday or a date; past due is overdue', () => {
    expect(homeReminderDueLabel(at(13, 15), now)).toMatchObject({ overdue: false })
    expect(homeReminderDueLabel(at(13, 15), now)!.label.startsWith('Today')).toBe(true)
    expect(homeReminderDueLabel(at(14, 9), now)!.label.startsWith('Tomorrow')).toBe(true)
    expect(homeReminderDueLabel(at(13, 9), now)).toMatchObject({ overdue: true })
    expect(homeReminderDueLabel('not a date', now)).toBeUndefined()
    // Written as Home's clock is.
    expect(homeReminderDueLabel(at(13, 15), now, '24h')!.short).toBe('15:00')
    expect(homeReminderDueLabel(at(13, 15), now, '12h')!.short).toMatch(/^3:00\sPM$/u)
  })

  test('a date more than half a year away says its year', () => {
    for (const year of [now.getFullYear() + 2, now.getFullYear() - 2]) {
      const far = homeReminderDueLabel(new Date(year, 0, 5, 9).toISOString(), now)!
      expect(far.short).toContain(String(year))
      expect(far.label).toContain(String(year))
    }
    const newYear = new Date(2026, 0, 5, 9)
    const label = homeReminderDueLabel(newYear.toISOString(), new Date(2025, 11, 20))!
    expect(label.short).not.toContain('2026')
  })
})

describe('home background', () => {
  const scene = { ...defaultHomeSettings, background: 'catalog' as const }

  test('dark theme shows its default scene', () => {
    expect(resolveHomeBackground(scene, context('dark'))).toEqual({
      kind: 'image',
      src: '/home/rainy-studio.webp',
      name: 'Rainy studio',
    })
  })

  test('light theme shows its default scene', () => {
    expect(resolveHomeBackground(scene, context('light'))).toEqual({
      kind: 'image',
      src: '/home/koi-garden.webp',
      name: 'Koi garden',
    })
  })

  test('each theme shows its own pick', () => {
    const settings = {
      ...scene,
      catalog: { dark: 'moonlit-harbor', light: 'seaside-balcony' },
    }
    expect(resolveHomeBackground(settings, context('dark'))).toMatchObject({
      src: '/home/moonlit-harbor.webp',
    })
    expect(resolveHomeBackground(settings, context('light'))).toMatchObject({
      src: '/home/seaside-balcony.webp',
    })
  })

  test('the stored record ignores a retired theme-matching field', () => {
    expect(normalizeHomeSettings({ version: 1, matchTheme: false })).not.toHaveProperty(
      'matchTheme'
    )
  })

  test('rotation stays within the scenes of the theme', () => {
    const settings = { ...defaultHomeSettings, background: 'rotate' as const }
    const srcs = (theme: 'dark' | 'light') =>
      [0, 1, 2, 3].map((launchSeed) => {
        const background = resolveHomeBackground(
          { ...settings, rotation: 'launch' },
          { ...context(theme), launchSeed }
        )
        return background.kind === 'image' ? background.src : background.kind
      })
    expect(new Set(srcs('dark'))).toEqual(
      new Set(['/home/rainy-studio.webp', '/home/moonlit-harbor.webp'])
    )
    expect(new Set(srcs('light'))).toEqual(
      new Set(['/home/koi-garden.webp', '/home/seaside-balcony.webp'])
    )
  })

  test('color mode paints the chosen swatch', () => {
    const settings = {
      ...defaultHomeSettings,
      background: 'color' as const,
      color: 'muted' as const,
    }
    expect(resolveHomeBackground(settings, context('dark'))).toEqual({
      kind: 'color',
      swatch: 'bg-muted',
    })
  })

  test('a custom color is stored lowercase and paints inline', () => {
    const settings = normalizeHomeSettings({
      ...defaultHomeSettings,
      background: 'color',
      backgroundChosen: true,
      color: '#1E3A8A',
    })
    expect(settings.color).toBe('#1e3a8a')
    expect(resolveHomeBackground(settings, context('light'))).toEqual({
      kind: 'color',
      swatch: 'bg-background',
      custom: '#1e3a8a',
    })
    expect(normalizeHomeSettings({ ...defaultHomeSettings, color: '#12345' }).color).toBe('theme')
    expect(normalizeHomeSettings({ ...defaultHomeSettings, color: 'plum' }).color).toBe('theme')
  })

  test('a custom color darker than a light card puts the header on a card', () => {
    for (const color of ['#1e3a8a', '#000000', '#996699', '#fde68a'] as const)
      expect(isDarkHomeColor(color)).toBe(true)
    for (const color of ['#ffffff', '#fafafa'] as const) expect(isDarkHomeColor(color)).toBe(false)
  })

  test('upload mode needs a stored upload', () => {
    const settings = { ...defaultHomeSettings, background: 'upload' as const }
    expect(resolveHomeBackground(settings, context('dark', true))).toEqual({ kind: 'upload' })
    expect(resolveHomeBackground(settings, context('dark')).kind).toBe('color')
  })

  test('rotation shows every scene of the theme to a profile saved when Home had one scene', () => {
    // v0.127 to v0.136 had Rainy studio alone, and every settings write stored that list.
    const settings = normalizeHomeSettings({
      version: 1,
      background: 'rotate',
      rotation: 'launch',
      rotate: ['rainy-studio'],
    })
    const shown = (theme: 'dark' | 'light') =>
      [0, 1].map((launchSeed) => {
        const background = resolveHomeBackground(settings, { ...context(theme), launchSeed })
        return background.kind === 'image' ? background.name : background.kind
      })
    expect(shown('dark')).toEqual(['Rainy studio', 'Moonlit harbor'])
    expect(shown('light')).toEqual(['Koi garden', 'Seaside balcony'])
  })

  test('rotation slots change hourly, daily or per launch', () => {
    const a = new Date(2026, 10, 13, 9)
    const b = new Date(2026, 10, 13, 10)
    expect(rotationSlot('daily', a, 1)).toBe(rotationSlot('daily', b, 1))
    expect(rotationSlot('hourly', a, 1)).not.toBe(rotationSlot('hourly', b, 1))
    expect(rotationSlot('launch', a, 42)).toBe(42)
  })
})

describe('home header', () => {
  test('greets by time of day', () => {
    expect(homeGreeting(new Date(2026, 0, 1, 8))).toBe('Good morning')
    expect(homeGreeting(new Date(2026, 0, 1, 14))).toBe('Good afternoon')
    expect(homeGreeting(new Date(2026, 0, 1, 20))).toBe('Good evening')
  })

  test('the clock can be turned off', () => {
    expect(formatHomeClock(new Date(), 'off')).toBe('')
    expect(formatHomeClock(new Date(2026, 0, 1, 14, 5), '24h')).toContain('14')
  })
})

describe('reminder picker', () => {
  const now = new Date(2026, 11, 5, 14, 12)

  test('offers every half hour of the day', () => {
    expect(HOME_REMINDER_TIMES).toHaveLength(48)
    expect(HOME_REMINDER_TIMES[0]).toBe('00:00')
    expect(HOME_REMINDER_TIMES[19]).toBe('09:30')
    expect(HOME_REMINDER_TIMES[47]).toBe('23:30')
  })

  test('a picked day keeps the chosen time, else 09:00', () => {
    const day = new Date(2026, 11, 9)
    const fresh = new Date(homeReminderAt(undefined, now, { day }))
    expect([fresh.getDate(), fresh.getHours(), fresh.getMinutes()]).toEqual([9, 9, 0])
    const current = new Date(2026, 11, 6, 17, 30).toISOString()
    const moved = new Date(homeReminderAt(current, now, { day }))
    expect([moved.getDate(), moved.getHours(), moved.getMinutes()]).toEqual([9, 17, 30])
  })

  test('a picked time keeps the chosen day, else today, or tomorrow once it has passed', () => {
    const fresh = new Date(homeReminderAt(undefined, now, { time: '18:30' }))
    expect([fresh.getDate(), fresh.getHours(), fresh.getMinutes()]).toEqual([5, 18, 30])
    const passed = new Date(homeReminderAt(undefined, now, { time: '00:00' }))
    expect([passed.getDate(), passed.getHours()]).toEqual([6, 0])
    const current = new Date(2026, 11, 8, 9, 0).toISOString()
    expect(homeReminderTime(homeReminderAt(current, now, { time: '07:00' }))).toBe('07:00')
    expect(new Date(homeReminderAt(current, now, { time: '07:00' })).getDate()).toBe(8)
  })
})

const pickedAt = (clock: string, time: string) =>
  homeReminderAt(undefined, new Date(clock), { time })

test('a time picked in the hour that repeats in autumn is today’s second one', () => {
  const zone = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    // 01:10 for the second time: 01:30 comes again in 20 minutes.
    expect(pickedAt('2026-11-01T01:10:00-05:00', '01:30')).toBe('2026-11-01T06:30:00.000Z')
    expect(pickedAt('2026-11-01T01:10:00-04:00', '01:30')).toBe('2026-11-01T05:30:00.000Z')
    expect(pickedAt('2026-11-01T01:40:00-05:00', '01:30')).toBe('2026-11-02T06:30:00.000Z')
    expect(pickedAt('2026-11-01T01:10:00-05:00', '00:30')).toBe('2026-11-02T05:30:00.000Z')
    expect(pickedAt('2026-03-08T03:10:00-04:00', '01:30')).toBe('2026-03-09T05:30:00.000Z')
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

describe('Home clock and reminder times', () => {
  test('follow a time zone change on the next task, with the same words', async () => {
    const instant = new Date('2026-01-01T13:05:00Z')
    const clockIn = (timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        hour12: false,
        timeZone,
      }).format(instant)
    const timeIn = (timeZone: string) =>
      new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', timeZone }).format(
        instant
      )
    const realZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(formatHomeClock(instant, '24h')).toBe(clockIn(realZone))
    expect(homeReminderDueLabel(instant.toISOString(), instant)?.short).toBe(timeIn(realZone))
    const original = Intl.DateTimeFormat.prototype.resolvedOptions
    Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
      return { ...original.call(this), timeZone: 'Pacific/Auckland' }
    }
    try {
      // A zone change reaches the page between tasks: the next task builds for the new zone.
      await Promise.resolve()
      expect(formatHomeClock(instant, '24h')).toBe(clockIn('Pacific/Auckland'))
      expect(homeReminderDueLabel(instant.toISOString(), instant)?.short).toBe(
        timeIn('Pacific/Auckland')
      )
    } finally {
      Intl.DateTimeFormat.prototype.resolvedOptions = original
    }
  })
})
