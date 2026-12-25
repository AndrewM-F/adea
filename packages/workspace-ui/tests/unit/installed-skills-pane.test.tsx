// Plugins › Skills over a fake client: the needs-desktop state, Installed (ADEA then External,
// badges, provenance, rescan, remove and adopt through the plan dialog), Discover (debounced
// search, suggestions, popularity apart from trust, preview, no harness chosen for the person) and
// the plan dialog's conflict choice and receipt.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  SkillInventoryEntry,
  SkillPlan,
  SkillPlanRequest,
  SkillPreview,
  SkillReceipt,
} from '@adea-ai/types/dev-runtime'
import type { SkillsClient } from '@adea-ai/dev-view/skills-client'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { default: SkillsPane } = await import('../../src/skills-pane')
const { SKILL_SEARCH_DEBOUNCE_MS } = await import('../../src/skills-browse-pane')

// Timers run on a fake clock the tests move, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = (ms = 10) => jest.advanceTimersByTimeAsync(ms)
const DIGEST = 'a'.repeat(64)

const entry = (
  overrides: Partial<SkillInventoryEntry> & { name: string }
): SkillInventoryEntry => ({
  id: overrides.name.padEnd(64, '0').slice(0, 64),
  realPath: `/home/me/.agents/skills/${overrides.name}`,
  linkPaths: [`/home/me/.agents/skills/${overrides.name}`],
  scope: 'global',
  digest: DIGEST,
  state: 'tracked',
  presence: {
    onDisk: true,
    managedByAdea: false,
    visibleTo: ['pi', 'codex'],
    loadedInSession: 'unknown',
  },
  conflictsWith: [],
  warnings: [],
  ...overrides,
})

const managed = entry({
  name: 'review',
  description: 'Review changes',
  presence: {
    onDisk: true,
    managedByAdea: true,
    visibleTo: ['pi', 'codex'],
    loadedInSession: 'unknown',
  },
  managedHarnesses: ['codex', 'pi'],
  provenance: {
    source: 'acme/skills',
    sourceType: 'github',
    commit: 'c'.repeat(40),
    recordedDigest: DIGEST,
    recordedIn: '/home/me/.agents/.skill-lock.json',
    license: { status: 'known', spdx: 'MIT' },
  },
})
const external = entry({ name: 'deploy', state: 'modified' })

const plan = (request: SkillPlanRequest, overrides: Partial<SkillPlan> = {}): SkillPlan => ({
  planId: 'plan-1',
  action: request.action,
  scope: request.skillScope,
  harnesses: request.harnesses,
  alsoVisibleTo: [],
  skills: [{ name: 'review', targetPath: '/home/me/.agents/skills/review', hasScripts: false }],
  writes: [
    {
      path: '/home/me/.agents/skills/review',
      kind: request.action === 'remove' ? 'delete' : 'create',
    },
    { path: '/home/me/.agents/.skill-lock.json', kind: 'replace' },
  ],
  conflicts: [],
  reloadRequired: request.harnesses,
  warnings: [],
  expiresAt: '2026-11-20T10:10:00Z',
  ...overrides,
})

const preview: SkillPreview = {
  previewId: 'preview-1',
  source: { input: 'acme/skills', type: 'github', url: 'https://github.com/acme/skills' },
  commit: 'd'.repeat(40),
  skills: [
    {
      name: 'review',
      description: 'Review changes',
      path: 'skills/review',
      digest: DIGEST,
      fileCount: 2,
      hasScripts: true,
      license: { status: 'unknown' },
    },
    {
      name: 'lint',
      path: 'skills/lint',
      digest: 'b'.repeat(64),
      fileCount: 1,
      hasScripts: false,
      license: { status: 'known', spdx: 'MIT' },
    },
  ],
  duplicates: [],
  warnings: [],
  expiresAt: '2026-11-20T10:10:00Z',
}

function fakeClient(
  options: {
    entries?: SkillInventoryEntry[]
    plan?: (request: SkillPlanRequest) => SkillPlan
    search?: () => Promise<never>
  } = {}
) {
  const calls = {
    inventory: [] as { refresh?: boolean }[],
    search: [] as string[],
    preview: [] as string[],
    plan: [] as SkillPlanRequest[],
    apply: [] as string[],
    cancel: [] as string[],
  }
  const receipt: SkillReceipt = {
    status: 'applied',
    written: [],
    removed: ['/home/me/.agents/skills/review'],
    lockWritten: true,
    manifestWritten: true,
    failures: [],
  }
  const client: SkillsClient = {
    available: () => true,
    inventory: async (input) => {
      calls.inventory.push(input.refresh ? { refresh: true } : {})
      return {
        entries: options.entries ?? [external, managed],
        scopes: input.scopes,
        truncated: false,
        warnings: [],
        observedAt: '2026-11-20T10:00:00Z',
      }
    },
    search: async (input) => {
      calls.search.push(input.query)
      if (options.search) return options.search()
      return {
        query: input.query,
        provider: 'skills.sh',
        cached: false,
        observedAt: '2026-11-20T10:00:00Z',
        results: [
          {
            id: 'acme/skills/review',
            name: 'review',
            source: 'acme/skills',
            sourceKind: 'github',
            installs: 1234,
            url: 'https://github.com/acme/skills',
          },
        ],
      }
    },
    preview: async (input) => {
      calls.preview.push(input.source)
      return preview
    },
    plan: async (request) => {
      calls.plan.push(request)
      return (options.plan ?? plan)(request)
    },
    apply: async (input) => {
      calls.apply.push(input.planId)
      return receipt
    },
    cancel: async (id) => {
      calls.cancel.push(id)
      return true
    },
  }
  return { client, calls }
}

function mount(client: SkillsClient | undefined, view: 'installed' | 'discover' = 'installed') {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => <SkillsPane view={view} {...(client ? { client: async () => client } : {})} />,
    root
  )
  return {
    root,
    done: () => {
      dispose()
      root.remove()
    },
  }
}

const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.getAttribute('aria-label') === name || item.textContent?.trim() === name
  )
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

test('without a desktop runtime the tab asks for ADEA on the computer', async () => {
  const { root, done } = mount(undefined)
  await settle()
  expect(root.querySelector('[data-skills-state="needs-desktop"]')?.textContent).toBe(
    'Open ADEA on your computer to manage skills.'
  )
  done()
  const off = mount({ ...fakeClient().client, available: () => false })
  await settle()
  expect(off.root.querySelector('[data-skills-state="needs-desktop"]')).not.toBeNull()
  off.done()
})

test('Installed lists ADEA skills first, with badges, and rescans from disk', async () => {
  const { client, calls } = fakeClient()
  const { root, done } = mount(client)
  await settle()
  expect(root.querySelector('[data-skills-view]')?.getAttribute('data-skills-view')).toBe(
    'installed'
  )
  const groups = [...root.querySelectorAll<HTMLElement>('[data-skill-group]')]
  expect(groups.map((group) => group.dataset.skillGroup)).toEqual(['managed', 'external'])
  expect(groups[0]!.textContent).toContain('Managed')
  expect(groups[1]!.textContent).toContain('External')
  expect(groups[1]!.textContent).toContain('Modified')
  expect(groups[0]!.textContent).toContain('Pi, Codex')
  button(root, 'Rescan installed skills')!.click()
  await settle()
  expect(calls.inventory).toEqual([{}, { refresh: true }])
  done()
})

test('an external skill is read-only; a managed one shows provenance and removes by plan', async () => {
  const { client, calls } = fakeClient()
  const { root, done } = mount(client)
  await settle()
  root.querySelector<HTMLButtonElement>('[data-skill-entry="deploy"]')!.click()
  await settle()
  const detail = root.querySelector('[data-skill-detail="deploy"]')!
  expect(detail.textContent).toContain('Found on this computer. ADEA leaves it as it is.')
  expect(button(detail, 'Remove')).toBeUndefined()
  button(detail, 'Back to skills')!.click()
  await settle()
  // Back lands on the skill that was open.
  expect(document.activeElement).toBe(root.querySelector('[data-skill-entry="deploy"]'))

  root.querySelector<HTMLButtonElement>('[data-skill-entry="review"]')!.click()
  await settle()
  const mine = root.querySelector('[data-skill-detail="review"]')!
  expect(mine.textContent).toContain('acme/skills')
  expect(mine.textContent).toContain('cccccccccccc')
  expect(mine.textContent).toContain('MIT')
  button(mine, 'Remove')!.click()
  await settle()
  expect(calls.plan[0]).toMatchObject({
    action: 'remove',
    entryIds: [managed.id],
    harnesses: ['codex', 'pi'],
    skillScope: 'global',
  })
  const open = dialog()!
  expect(open.textContent).toContain('Remove review')
  expect(open.textContent).toContain('/home/me/.agents/.skill-lock.json')
  expect(open.textContent).toContain('Restart Codex, Pi sessions to load the change.')
  button(open, 'Remove')!.click()
  await settle()
  expect(calls.apply).toEqual(['plan-1'])
  expect(dialog()!.textContent).toContain('Done.')
  expect(calls.inventory.at(-1)).toEqual({ refresh: true })
  // Done stands where Apply was pressed, and takes the focus Apply had.
  expect(document.activeElement).toBe(button(dialog()!, 'Done')!)
  button(dialog()!, 'Done')!.click()
  await settle()
  expect(dialog()).toBeNull()
  done()
})

test('an external skill is adopted only through a plan the person confirms', async () => {
  const invalid = entry({ name: 'broken', state: 'invalid' })
  const { client, calls } = fakeClient({
    entries: [external, invalid],
    plan: (request) =>
      plan(request, {
        skills: [
          {
            name: 'deploy',
            targetPath: external.realPath,
            currentDigest: DIGEST,
            hasScripts: false,
          },
        ],
        writes: [{ path: '/data/dev-runtime/skills/managed.json', kind: 'create' }],
        reloadRequired: [],
      }),
  })
  const { root, done } = mount(client)
  await settle()
  root.querySelector<HTMLButtonElement>('[data-skill-entry="broken"]')!.click()
  await settle()
  expect(button(root.querySelector('[data-skill-detail="broken"]')!, 'Adopt')).toBeUndefined()
  button(root, 'Back to skills')!.click()
  await settle()

  root.querySelector<HTMLButtonElement>('[data-skill-entry="deploy"]')!.click()
  await settle()
  const detail = root.querySelector('[data-skill-detail="deploy"]')!
  button(detail, 'Adopt')!.click()
  await settle()
  expect(calls.plan).toEqual([
    {
      action: 'adopt',
      entryIds: [external.id],
      harnesses: ['pi', 'codex'],
      skillScope: 'global',
      operationId: expect.stringMatching(/^skills-plan-/),
    },
  ])
  expect(calls.apply).toEqual([])
  const open = dialog()!
  expect(open.textContent).toContain('Adopt deploy')
  expect(open.textContent).toContain('/data/dev-runtime/skills/managed.json')
  // Nothing changes on disk, so there is no license badge and no restart notice.
  expect(open.textContent).not.toContain('license')
  expect(open.textContent).not.toContain('Restart')
  button(open, 'Adopt')!.click()
  await settle()
  expect(calls.apply).toEqual(['plan-1'])
  expect(dialog()!.textContent).toContain('Done.')
  button(dialog()!, 'Done')!.click()
  await settle()
  done()
})

test('Discover searches after a pause, previews, and leaves harnesses to the person', async () => {
  const { client, calls } = fakeClient()
  const { root, done } = mount(client, 'discover')
  await settle()
  const search = root.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  for (const text of ['r', 're', 'rev']) {
    search.value = text
    search.dispatchEvent(new InputEvent('input', { bubbles: true }))
  }
  await settle(SKILL_SEARCH_DEBOUNCE_MS + 30)
  expect(calls.search).toEqual(['rev'])
  const hit = root.querySelector('[data-skill-hit="review"]')!
  expect(hit.textContent).toContain('acme/skills')
  expect(hit.textContent).toContain('1.2k installs')
  hit.querySelector('button')!.click()
  await settle()
  expect(calls.preview).toEqual(['acme/skills'])
  const view = root.querySelector('[data-skill-preview]')!
  expect(view.textContent).toContain('Not reviewed by ADEA.')
  expect(view.textContent).toContain('Unknown license')
  expect(view.textContent).toContain('Scripts')
  const harnesses = view.querySelector('[aria-label="Harnesses"]')!
  expect(
    [...harnesses.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].some(
      (box) => box.checked
    )
  ).toBe(false)
  const review = button(view, 'Review install')!
  expect(review.disabled).toBe(true)
  harnesses.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
  await settle()
  expect(review.disabled).toBe(false)
  review.click()
  await settle()
  expect(calls.plan[0]).toMatchObject({
    action: 'install',
    previewId: 'preview-1',
    skills: ['review'],
    harnesses: ['pi'],
    skillScope: 'global',
  })
  button(dialog()!, 'Cancel')!.click()
  await settle()
  done()
})

test('Discover offers suggested searches until something is typed', async () => {
  const { client, calls } = fakeClient()
  const { root, done } = mount(client, 'discover')
  await settle()
  const suggestions = root.querySelector('[aria-label="Suggested searches"]')!
  expect(suggestions).not.toBeNull()
  button(suggestions, 'testing')!.click()
  await settle()
  expect(calls.search).toEqual(['testing'])
  expect(root.querySelector('[aria-label="Suggested searches"]')).toBeNull()
  // The pressed suggestion left: focus goes to the field it filled in, and the count is spoken.
  expect(document.activeElement).toBe(root.querySelector('[aria-label="Search skills"]'))
  expect([...root.querySelectorAll('[role="status"]')].map((line) => line.textContent)).toContain(
    '1 skill found.'
  )
  const results = root.querySelector('[aria-label="Results"]')!
  expect(results.className).toContain('@3xl:grid-cols-3')
  done()
})

test('a rate-limited search says when to try again', async () => {
  const { client } = fakeClient({
    search: () =>
      Promise.reject(
        Object.assign(new Error('slow'), { code: 'rate-limited', retryAfterMs: 4200 })
      ),
  })
  const { root, done } = mount(client, 'discover')
  await settle()
  const search = root.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  search.value = 'review'
  search.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle(SKILL_SEARCH_DEBOUNCE_MS + 30)
  expect(root.textContent).toContain('Too many searches. Try again in 5 s.')
  done()
})

// #318: after a 429, Try again shows once the cooldown has passed, and the same query typed again
// is sent again instead of being swallowed by the unchanged search text.
test('a rate-limited search offers Try again after the cooldown and resends the same query', async () => {
  let limited = true
  const { client, calls } = fakeClient({
    search: () =>
      limited
        ? Promise.reject(
            Object.assign(new Error('slow'), { code: 'rate-limited', retryAfterMs: 60 })
          )
        : Promise.reject(Object.assign(new Error('down'), { code: 'offline' })),
  })
  const { root, done } = mount(client, 'discover')
  await settle()
  const search = root.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  const enter = (text: string) => {
    search.value = text
    search.dispatchEvent(new InputEvent('input', { bubbles: true }))
  }
  enter('review')
  await settle(SKILL_SEARCH_DEBOUNCE_MS + 30)
  expect(calls.search).toEqual(['review'])
  expect(root.textContent).toContain('Too many searches. Try again in 1 s.')
  expect(button(root, 'Try again')).toBeUndefined()
  await settle(80)
  expect(root.textContent).not.toContain('Try again in 1 s.')
  limited = false
  button(root, 'Try again')!.click()
  await settle()
  expect(calls.search).toEqual(['review', 'review'])
  // The same query entered again is a new request, not a no-op.
  enter('revie')
  enter('review')
  await settle(SKILL_SEARCH_DEBOUNCE_MS + 30)
  expect(calls.search).toEqual(['review', 'review', 'review'])
  done()
})

test('a modified skill blocks Apply until a choice re-plans with it', async () => {
  const { client, calls } = fakeClient({
    plan: (request) =>
      plan(request, {
        conflicts: [
          {
            path: '/home/me/.agents/skills/review',
            kind: 'modified',
            reason: 'Changed on disk since ADEA installed it',
            choices: ['keep-local', 'replace', 'side-by-side'],
          },
        ],
        ...(request.onConflict ? { resolution: request.onConflict } : {}),
      }),
  })
  const { root, done } = mount(client)
  await settle()
  root.querySelector<HTMLButtonElement>('[data-skill-entry="review"]')!.click()
  await settle()
  button(root.querySelector('[data-skill-detail="review"]')!, 'Update')!.click()
  await settle()
  expect(calls.plan[0]).toMatchObject({ action: 'update', previewId: 'preview-1' })
  const open = dialog()!
  expect(open.textContent).toContain('Changed on disk since ADEA installed it')
  expect(button(open, 'Apply')!.disabled).toBe(true)
  const choices = [...open.querySelectorAll<HTMLElement>('[role="radio"]')]
  expect(choices).toHaveLength(3)
  choices[2]!.click()
  await settle()
  expect(calls.plan.at(-1)?.onConflict).toBe('side-by-side')
  expect(button(dialog()!, 'Apply')!.disabled).toBe(false)
  button(dialog()!, 'Cancel')!.click()
  await settle()
  done()
})

// Feedback (Nov 27): a folder on the Plugins page is picked with the shared path field, never a
// plain input: folder typeahead over the host's browse and a Browse button for the native panel.
test('the project folder is the shared path field: typeahead, Browse, applied on a pick', async () => {
  const { client } = fakeClient()
  const root = document.createElement('div')
  document.body.append(root)
  const listed: string[] = []
  const dispose = render(
    () => (
      <SkillsPane
        view="installed"
        scope="project"
        client={async () => client}
        paths={{
          browse: async (directoryPath) => {
            listed.push(directoryPath)
            return {
              parentPath: '/home/me',
              entries: [{ name: 'site', fullPath: '/home/me/site' }],
            }
          },
          pickFolder: async () => '/home/me/picked',
        }}
      />
    ),
    root
  )
  await settle()
  const field = root.querySelector<HTMLInputElement>('input[aria-label="Project folder"]')!
  expect(field.getAttribute('role')).toBe('combobox')
  field.focus()
  await settle()
  field.value = '~/'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await settle(20)
  expect(listed).toEqual(['~/'])
  const option = root.querySelector<HTMLElement>('[role="option"]')!
  expect(option.textContent).toContain('site')
  option.click()
  await settle()
  expect(field.value).toBe('/home/me/site')
  button(root, 'Browse for a folder')!.click()
  await settle()
  expect(field.value).toBe('/home/me/picked')
  dispose()
  root.remove()
})

test('a search hit is named by what it shows, and Back returns to it', async () => {
  const { client } = fakeClient()
  const { root, done } = mount(client, 'discover')
  await settle()
  button(root.querySelector('[aria-label="Suggested searches"]')!, 'testing')!.click()
  await settle()
  const hit = () => root.querySelector<HTMLButtonElement>('[data-skill-hit="review"] button')!
  expect(hit().getAttribute('aria-label')).toBeNull()
  hit().focus()
  hit().click()
  await settle()
  button(root, 'Back to results')!.click()
  await settle()
  expect(document.activeElement).toBe(hit())
  done()
})

test('a result whose preview fails keeps keyboard focus', async () => {
  const { client } = fakeClient()
  const failed = Promise.withResolvers<never>()
  const { root, done } = mount({ ...client, preview: () => failed.promise }, 'discover')
  await settle()
  button(root.querySelector('[aria-label="Suggested searches"]')!, 'testing')!.click()
  await settle()
  const hit = root.querySelector<HTMLButtonElement>('[data-skill-hit="review"] button')!
  hit.focus()
  hit.click()
  await settle()
  // A native `disabled` would drop the focus; the browser does so, the test DOM does not.
  expect(hit.disabled).toBe(false)
  expect(hit.getAttribute('aria-disabled')).toBe('true')
  failed.reject(new Error('offline'))
  await settle()
  expect(hit.getAttribute('aria-disabled')).toBeNull()
  expect(document.activeElement).toBe(hit)
  done()
})
