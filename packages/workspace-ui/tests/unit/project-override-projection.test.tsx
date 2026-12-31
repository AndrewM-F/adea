// Settings › Machines › Execution › Projects over many workspaces: a status read that does not
// change what a project can pick must not recreate every row's choices, while a project save and a
// capability change still update the rows they affect.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { MachineSettings } = await import('../../src/machine-settings')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const prerequisite = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id,
  state,
  install: { available: true },
  job: { state: 'idle' },
  deferred: false,
  ...extra,
})

const report = (git: 'ready' | 'missing', docker: 'ready' | 'unsupported') => ({
  host: { platform: 'linux', arch: 'x64' },
  observedAt: '2026-12-07T00:00:00.000Z',
  modes: [],
  prerequisites: [
    prerequisite('git', git, git === 'ready' ? { version: '2.45.0' } : { reason: 'not_installed' }),
    prerequisite('gitbutler', 'ready', { version: '0.23.2' }),
    prerequisite(
      'docker-sandboxes',
      docker,
      docker === 'ready' ? { version: '1.0.0' } : { detail: 'Not on this host.' }
    ),
  ],
})

const PROJECT_COUNT = 24

function fixture() {
  const bindings = Array.from({ length: PROJECT_COUNT }, (_, index) => ({
    id: `p${String(index).padStart(2, '0')}`,
    repoIds: [],
    lifecycle: 'ready',
    version: 1,
    executionMode: null as string | null,
  }))
  const names = new Map(
    bindings.map((project, index) => [
      project.id,
      `Project ${String(PROJECT_COUNT - index).padStart(2, '0')}`,
    ])
  )
  const [fleetState, setFleetState] = createSignal({
    local: { report: report('ready', 'ready'), loading: false },
  })
  const fleet = {
    state: (id: string) => fleetState()[id as 'local'] ?? { loading: false },
    async refresh() {},
    async install() {
      return undefined
    },
    async cancel() {
      return undefined
    },
    async defer() {
      return undefined
    },
    async act() {},
    plan: () => [],
    async apply() {
      return []
    },
  }
  let pending: (() => void) | undefined
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }),
    async execute(command: {
      operation: string
      body?: { projectId?: string; patch?: { executionMode?: string | null } }
    }) {
      const base = { schemaVersion: 1, operation: command.operation, requestId: '' }
      if (command.operation === 'dev.project.update') {
        await updateGate
        const id = command.body?.projectId
        const mode = command.body?.patch?.executionMode ?? null
        return {
          ...base,
          ok: true,
          value: { ...bindings.find((binding) => binding.id === id), executionMode: mode },
        }
      }
      if (command.operation === 'dev.project.list')
        return { ...base, ok: true, value: { items: bindings } }
      return { ...base, ok: true, value: { items: [] } }
    },
  }
  let updateGate: Promise<void> = Promise.resolve()
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <>
          <Toaster />
          <MachineSettings
            section="machine-execution"
            runtime={runtime as never}
            local={{
              read: async () => ({ executionMode: 'local', worktrees: 'auto' }),
              write: async () => true,
            }}
            localExecutionMode="local"
            projectNames={names}
            prerequisites={fleet as never}
            onSelectSection={() => undefined}
          />
        </>
      ),
      host
    )
  )
  return {
    host,
    bindings,
    setFleetState,
    gateUpdate: () => {
      updateGate = new Promise<void>((resolve) => {
        pending = resolve
      })
    },
    releaseUpdate: () => pending?.(),
  }
}

const settle = async () => {
  for (let turn = 0; turn < 8; turn++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const projectRows = (host: HTMLElement) => [
  ...host.querySelectorAll<HTMLElement>('[data-project-override]'),
]
const buttonsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLButtonElement>('button')]

test('an unchanged status refresh keeps every project row and its option nodes', async () => {
  const view = fixture()
  await settle()
  const rows = projectRows(view.host)
  expect(rows).toHaveLength(PROJECT_COUNT)
  expect(
    rows.map((row) => row.querySelector('[data-slot="settings-row-label"]')?.textContent)
  ).toEqual(
    Array.from(
      { length: PROJECT_COUNT },
      (_, index) => `Project ${String(index + 1).padStart(2, '0')}`
    )
  )
  const options = rows.map(buttonsOf)
  expect(
    options.every(
      (buttons) =>
        buttons.map((button) => button.textContent).join('|') ===
        'Default (Local)|Local|Worktree|Sandbox'
    )
  ).toBe(true)

  const created: string[] = []
  const createElement = document.createElement.bind(document)
  const createTextNode = document.createTextNode.bind(document)
  document.createElement = ((...args: Parameters<typeof createElement>) => {
    created.push(`e:${String(args[0])}`)
    return createElement(...args)
  }) as typeof document.createElement
  document.createTextNode = ((data: string) => {
    created.push('t')
    return createTextNode(data)
  }) as typeof document.createTextNode
  try {
    for (let index = 0; index < 10; index += 1) {
      view.setFleetState({
        local: {
          report: report(index % 2 === 0 ? 'missing' : 'ready', 'ready'),
          loading: false,
        },
      })
      flush()
    }
  } finally {
    document.createElement = createElement
    document.createTextNode = createTextNode
  }
  expect(projectRows(view.host).map(buttonsOf)).toEqual(options)
  for (const [rowIndex, row] of projectRows(view.host).entries())
    expect(buttonsOf(row).map((button) => button)).toEqual(options[rowIndex]!)
  // At most a handful of prerequisite text nodes per status read, never one set per project row.
  expect(created.length).toBeLessThanOrEqual(10 * 12)
})

test('a capability change updates the disabled choice, and a save updates and re-enables its row', async () => {
  const view = fixture()
  await settle()
  const rows = projectRows(view.host)
  const sandbox = () => buttonsOf(rows[0]!).find((button) => button.textContent === 'Sandbox')!
  expect(sandbox().getAttribute('aria-disabled')).toBeNull()

  view.setFleetState({
    local: { report: report('ready', 'unsupported'), loading: false },
  })
  flush()
  await settle()
  expect(sandbox().getAttribute('aria-disabled')).toBe('true')

  const target = rows[3]!
  const local = buttonsOf(target).find((button) => button.textContent === 'Local')!
  local.focus()
  view.gateUpdate()
  local.click()
  await settle()
  expect(buttonsOf(target).every((button) => button.getAttribute('aria-disabled') === 'true')).toBe(
    true
  )
  view.releaseUpdate()
  await settle()
  expect(projectRows(view.host)[3]).toBe(target)
  expect(
    buttonsOf(target)
      .find((button) => button.textContent === 'Local')
      ?.getAttribute('aria-pressed')
  ).toBe('true')
  expect(target.textContent).toContain('Own mode')
  expect(
    buttonsOf(target)
      .find((button) => button.textContent === 'Sandbox')
      ?.getAttribute('aria-disabled')
  ).toBe('true')
  expect(document.activeElement).toBe(local)
  expect(projectRows(view.host)[0]).toBe(rows[0]!)
  expect(
    buttonsOf(rows[0]!)
      .find((button) => button.textContent === 'Sandbox')
      ?.getAttribute('aria-disabled')
  ).toBe('true')
  expect(
    buttonsOf(rows[0]!)
      .filter((button) => button.textContent !== 'Sandbox')
      .every((button) => button.getAttribute('aria-disabled') === null)
  ).toBe(true)
})

test('a completed save re-enables every supported option without needing a capability change', async () => {
  const view = fixture()
  await settle()
  const row = projectRows(view.host)[0]!
  const local = buttonsOf(row).find((button) => button.textContent === 'Local')!
  local.focus()
  view.gateUpdate()
  local.click()
  await settle()
  expect(
    buttonsOf(row).every(
      (button) =>
        button.getAttribute('aria-disabled') === 'true' && button.hasAttribute('data-disabled')
    )
  ).toBe(true)
  view.releaseUpdate()
  await settle()
  // A status read that does not change availability should not be needed to clear the saving state.
  for (const button of buttonsOf(row)) {
    expect(button.hasAttribute('data-disabled')).toBe(false)
    expect(button.getAttribute('aria-disabled')).toBeNull()
  }
  expect(document.activeElement).toBe(local)
  expect(buttonsOf(row).find((button) => button.textContent === 'Local')).toBe(local)
  view.setFleetState({ local: { report: report('missing', 'ready'), loading: false } })
  await settle()
  for (const button of buttonsOf(row)) {
    expect(button.hasAttribute('data-disabled')).toBe(false)
    expect(button.getAttribute('aria-disabled')).toBeNull()
  }
  const worktree = buttonsOf(row).find((button) => button.textContent === 'Worktree')!
  local.focus()
  local.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  expect(document.activeElement).toBe(worktree)
  worktree.click()
  await settle()
  expect(worktree.getAttribute('aria-pressed')).toBe('true')
})
