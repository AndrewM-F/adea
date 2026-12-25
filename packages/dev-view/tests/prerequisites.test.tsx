// adea#330, controller side: the rows and actions a prerequisite list shows, the bulk apply plan
// with per-machine overrides, the machine-keyed fleet (parallel, isolated, stale replies dropped)
// and the PrerequisiteList component. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { until } from './until'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click'])
const { createRoot, createSignal, flush } = await import('solid-js')
const { prerequisiteModeReport } = await import('@adea-ai/types/dev-runtime')
const {
  createPrerequisiteFleet,
  planPrerequisiteApply,
  prerequisiteActions,
  prerequisiteRows,
  PrerequisiteList,
  runtimePrerequisitePort,
  PrerequisiteClientError,
} = await import('../src/prerequisites')

afterAll(() => GlobalRegistrator.unregister())

type Status = import('@adea-ai/types/dev-runtime').PrerequisiteStatus
type Report = import('@adea-ai/types/dev-runtime').HostPrerequisiteReport
type Port = import('../src/prerequisites').PrerequisitePort

const now = '2026-12-06T12:00:00.000Z'
const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const status = (id: Status['id'], change: Partial<Status> = {}): Status =>
  ({
    id,
    state: 'missing',
    reason: 'not_installed',
    install: { available: true, source: 'winget' },
    job: { state: 'idle' },
    deferred: false,
    ...change,
  }) as Status
const ready = (id: Status['id'], version = '1.0.0') =>
  status(id, { state: 'ready', reason: undefined, version, install: { available: false } })

function report(prerequisites: Status[]): Report {
  return {
    host: { platform: 'darwin', arch: 'arm64' },
    observedAt: now,
    prerequisites,
    modes: (['local', 'worktree', 'sandbox'] as const).map((mode) =>
      prerequisiteModeReport(mode, prerequisites)
    ),
  }
}

describe('rows and actions', () => {
  test('a mode lists required then recommended prerequisites', () => {
    const rows = prerequisiteRows(
      report([ready('git', '2.43.0'), status('gitbutler'), status('docker-sandboxes')]),
      'local'
    )
    expect(rows.map((row) => [row.id, row.required, row.stateLabel, row.detail])).toEqual([
      ['git', false, 'Ready', '2.43.0'],
      ['gitbutler', false, 'Not installed', undefined],
    ])
    expect(prerequisiteRows(report([status('docker-sandboxes')]), 'sandbox')[0]).toMatchObject({
      id: 'docker-sandboxes',
      required: true,
      tone: 'warning',
    })
  })

  test('each state offers the right actions', () => {
    expect(prerequisiteActions(ready('git'))).toEqual([])
    expect(prerequisiteActions(status('git'))).toEqual(['install', 'recheck', 'defer'])
    expect(prerequisiteActions(status('git', { deferred: true }))).toEqual([
      'install',
      'recheck',
      'undefer',
    ])
    expect(
      prerequisiteActions(status('git', { state: 'failed', reason: 'install_failed' }))
    ).toEqual(['retry', 'recheck', 'defer'])
    expect(
      prerequisiteActions(
        status('git', { job: { state: 'running', phase: 'installing', startedAt: now } })
      )
    ).toEqual(['cancel'])
    expect(
      prerequisiteActions(
        status('docker-sandboxes', {
          state: 'unsupported',
          reason: 'os_version',
          install: { available: false, docsUrl: 'https://docs.docker.com/' },
        })
      )
    ).toEqual(['learn'])
    expect(
      prerequisiteActions(
        status('docker-sandboxes', {
          state: 'action_required',
          reason: 'sign_in',
          install: { available: false, command: 'sbx login' },
        })
      )
    ).toEqual(['copy', 'recheck'])
    expect(
      prerequisiteActions(
        status('git', { install: { available: false, command: 'sudo apt install git' } })
      )
    ).toEqual(['copy', 'recheck', 'defer'])
  })

  test('labels say what a person needs to know', () => {
    const label = (change: Partial<Status>) =>
      prerequisiteRows(report([status('git', change)]), 'worktree')[0]!.stateLabel
    expect(label({ reason: 'outdated' })).toBe('Update needed')
    expect(label({ deferred: true })).toBe('Not now')
    expect(label({ state: 'action_required', reason: 'sign_in' })).toBe('Sign in needed')
    expect(label({ state: 'action_required', reason: 'finish_install' })).toBe('Finish install')
    expect(label({ state: 'action_required', reason: 'permission' })).toBe('Permission needed')
    expect(label({ state: 'unsupported', reason: 'platform' })).toBe('Unsupported')
    expect(label({ state: 'failed', reason: 'install_failed' })).toBe('Failed')
    expect(
      prerequisiteRows(
        report([
          status('git', {
            job: { state: 'running', phase: 'downloading', percent: 30, startedAt: now },
          }),
        ]),
        'worktree'
      )[0]
    ).toMatchObject({ stateLabel: 'Installing', percent: 30, tone: 'pending' })
  })
})

describe('bulk apply plan', () => {
  const mac = report([ready('git'), status('docker-sandboxes')])
  const oldMac = report([
    ready('git'),
    status('docker-sandboxes', { state: 'unsupported', reason: 'os_version' }),
  ])
  const linux = report([
    status('git', { install: { available: false, command: 'sudo apt install git' } }),
    status('docker-sandboxes', { state: 'action_required', reason: 'sign_in' }),
  ])

  test('plans each machine on its own; incompatible and offline machines are left out', () => {
    const plan = planPrerequisiteApply(
      [
        { machineId: 'mac', report: mac },
        { machineId: 'old', report: oldMac },
        { machineId: 'linux', report: linux },
        { machineId: 'offline' },
      ],
      'sandbox'
    )
    expect(plan).toEqual([
      {
        machineId: 'mac',
        mode: 'sandbox',
        compatible: true,
        readiness: 'needs_setup',
        installs: ['docker-sandboxes'],
        manual: [],
        overridden: false,
      },
      {
        machineId: 'old',
        mode: 'sandbox',
        compatible: false,
        readiness: 'unsupported',
        installs: [],
        manual: [],
        overridden: false,
      },
      {
        machineId: 'linux',
        mode: 'sandbox',
        compatible: true,
        readiness: 'needs_setup',
        installs: [],
        manual: ['docker-sandboxes'],
        overridden: false,
      },
      {
        machineId: 'offline',
        mode: 'sandbox',
        compatible: false,
        readiness: 'unknown',
        installs: [],
        manual: [],
        overridden: false,
      },
    ])
  })

  test('a per-machine override replaces the bulk mode there only', () => {
    const plan = planPrerequisiteApply(
      [
        { machineId: 'mac', report: mac },
        { machineId: 'old', report: oldMac },
      ],
      'sandbox',
      { old: 'worktree' }
    )
    expect(plan[1]).toMatchObject({
      machineId: 'old',
      mode: 'worktree',
      compatible: true,
      readiness: 'ready',
      overridden: true,
    })
    expect(plan[0]).toMatchObject({ mode: 'sandbox', overridden: false })
  })
})

/** A fake machine: replies from its own report, installs settle when the test says. */
function machine(initial: Report) {
  let current = initial
  const calls: string[] = []
  const port: Port = {
    status: async (options) => {
      calls.push(options?.refresh ? 'recheck' : 'status')
      return current
    },
    install: async (id) => {
      calls.push(`install ${id}`)
      return current
    },
    cancel: async (id) => {
      calls.push(`cancel ${id}`)
      return current
    },
    defer: async (id, deferred) => {
      calls.push(`defer ${id} ${deferred}`)
      return current
    },
  }
  return { port, calls, set: (next: Report) => (current = next) }
}

const running = (id: Status['id']) =>
  status(id, { job: { state: 'running', phase: 'installing', startedAt: now } })

describe('fleet', () => {
  test('installs on each machine in parallel; one failing never holds back another', async () => {
    const mac = machine(report([ready('git'), running('docker-sandboxes')]))
    const win = machine(report([ready('git'), running('docker-sandboxes')]))
    const sleeps: number[] = []
    let step = 0
    const fleet = createRoot(() =>
      createPrerequisiteFleet({
        port: (id) => (id === 'mac' ? mac.port : id === 'win' ? win.port : undefined),
        sleep: async (ms) => {
          sleeps.push(ms)
          step += 1
          // The Mac finishes; Windows fails.
          if (step >= 2) {
            mac.set(report([ready('git'), ready('docker-sandboxes')]))
            win.set(
              report([
                ready('git'),
                status('docker-sandboxes', { state: 'failed', reason: 'install_failed' }),
              ])
            )
          }
        },
      })
    )
    const outcomes = await fleet.apply([
      {
        machineId: 'mac',
        mode: 'sandbox',
        compatible: true,
        readiness: 'needs_setup',
        installs: ['docker-sandboxes'],
        manual: [],
        overridden: false,
      },
      {
        machineId: 'win',
        mode: 'sandbox',
        compatible: true,
        readiness: 'needs_setup',
        installs: ['docker-sandboxes'],
        manual: [],
        overridden: false,
      },
      {
        machineId: 'old',
        mode: 'sandbox',
        compatible: false,
        readiness: 'unsupported',
        installs: [],
        manual: [],
        overridden: false,
      },
      {
        machineId: 'ready',
        mode: 'worktree',
        compatible: true,
        readiness: 'ready',
        installs: [],
        manual: [],
        overridden: false,
      },
    ])
    expect(outcomes).toEqual([
      { machineId: 'mac', result: 'installed' },
      { machineId: 'win', result: 'failed' },
      { machineId: 'old', result: 'skipped' },
      { machineId: 'ready', result: 'ready' },
    ])
    expect(mac.calls[0]).toBe('install docker-sandboxes')
    expect(win.calls[0]).toBe('install docker-sandboxes')
    expect(fleet.state('mac').report?.prerequisites[1]?.state).toBe('ready')
  })

  test('an install is still followed after a status read that failed', async () => {
    const mac = machine(report([running('docker-sandboxes')]))
    let reads = 0
    const port: Port = {
      ...mac.port,
      status: async (options) => {
        reads += 1
        if (reads === 1) throw new Error('no answer')
        mac.set(report([ready('docker-sandboxes')]))
        return mac.port.status(options)
      },
    }
    const fleet = createRoot(() =>
      createPrerequisiteFleet({ port: () => port, sleep: async () => undefined })
    )
    await fleet.install('mac', 'docker-sandboxes')
    expect(fleet.state('mac').report?.prerequisites[0]?.state).toBe('ready')
    expect(fleet.state('mac').error).toBeUndefined()
  })

  test('an install found running on a first read is followed to its end', async () => {
    const mac = machine(report([running('docker-sandboxes')]))
    const step = Promise.withResolvers<void>()
    const fleet = createRoot(() =>
      createPrerequisiteFleet({ port: () => mac.port, sleep: () => step.promise })
    )
    await fleet.refresh(['mac'])
    await fleet.refresh(['mac'])
    expect(fleet.state('mac').report?.prerequisites[0]?.job.state).toBe('running')
    mac.set(report([ready('docker-sandboxes')]))
    step.resolve()
    await until(
      () => fleet.state('mac').report?.prerequisites[0]?.state === 'ready',
      'the finished install'
    )
    // Two reads found it running; one follower asked for its end.
    expect(mac.calls).toEqual(['status', 'status', 'status'])
  })

  test('a refused install says why, also while another install is being followed', async () => {
    const mac = machine(report([status('gitbutler'), running('docker-sandboxes')]))
    const refuse = Promise.withResolvers<Report>()
    let step = Promise.withResolvers<void>()
    const port: Port = { ...mac.port, install: () => refuse.promise }
    const fleet = createRoot(() =>
      createPrerequisiteFleet({ port: () => port, sleep: () => step.promise })
    )
    await fleet.refresh(['mac'])
    const asked = fleet.install('mac', 'gitbutler')
    const poll = async () => {
      const reads = mac.calls.length
      const due = step
      step = Promise.withResolvers<void>()
      due.resolve()
      await until(() => mac.calls.length > reads, 'a status read')
    }
    // The other install's status read overtakes the refusal, and one more follows it.
    await poll()
    refuse.reject(new Error('ADEA cannot install this here.'))
    await asked
    expect(fleet.state('mac').error).toBe('ADEA cannot install this here.')
    await poll()
    await until(() => !fleet.state('mac').loading, 'the status answer')
    expect(fleet.state('mac').error).toBe('ADEA cannot install this here.')
    await fleet.act('mac', 'gitbutler', 'defer')
    expect(fleet.state('mac').error).toBeUndefined()
  })

  test('Check again follows an install another device started', async () => {
    const mac = machine(report([status('docker-sandboxes')]))
    const step = Promise.withResolvers<void>()
    const fleet = createRoot(() =>
      createPrerequisiteFleet({ port: () => mac.port, sleep: () => step.promise })
    )
    await fleet.refresh(['mac'])
    mac.set(report([running('docker-sandboxes')]))
    await fleet.act('mac', 'docker-sandboxes', 'recheck')
    mac.set(report([ready('docker-sandboxes')]))
    step.resolve()
    await until(
      () => fleet.state('mac').report?.prerequisites[0]?.state === 'ready',
      'the finished install'
    )
  })

  test('an unreachable machine reports an error and keeps its last known report', async () => {
    const mac = machine(report([ready('git')]))
    let online = true
    const fleet = createRoot(() =>
      createPrerequisiteFleet({ port: () => (online ? mac.port : undefined) })
    )
    await fleet.refresh(['mac'])
    online = false
    await fleet.refresh(['mac'])
    expect(fleet.state('mac')).toMatchObject({
      loading: false,
      error: 'That machine is not connected.',
      report: { prerequisites: [{ id: 'git', state: 'ready' }] },
    })
  })

  test('a slow older reply never overwrites a newer one', async () => {
    let release: (() => void) | undefined
    const old = report([status('git')])
    const fresh = report([ready('git')])
    let first = true
    const port: Port = {
      status: () => {
        if (!first) return Promise.resolve(fresh)
        first = false
        return new Promise((resolve) => (release = () => resolve(old)))
      },
      install: async () => fresh,
      cancel: async () => fresh,
      defer: async () => fresh,
    }
    const fleet = createRoot(() => createPrerequisiteFleet({ port: () => port }))
    const slow = fleet.refresh(['m'])
    await fleet.refresh(['m'])
    release?.()
    await slow
    expect(fleet.state('m').report?.prerequisites[0]?.state).toBe('ready')
  })

  test('row actions map onto the machine’s port', async () => {
    const m = machine(report([status('git')]))
    const fleet = createRoot(() => createPrerequisiteFleet({ port: () => m.port }))
    await fleet.act('m', 'git', 'defer')
    await fleet.act('m', 'git', 'undefer')
    await fleet.act('m', 'git', 'recheck')
    await fleet.act('m', 'git', 'cancel')
    await fleet.act('m', 'git', 'retry')
    expect(m.calls).toEqual([
      'defer git true',
      'defer git false',
      'recheck',
      'cancel git',
      'install git',
    ])
  })
})

describe('runtime port', () => {
  test('targets the given scope, sends approval, and decodes the reply', async () => {
    const sent: { operation: string; body: unknown; scope: unknown }[] = []
    const value = report([ready('git')])
    const port = runtimePrerequisitePort({
      scope: () => scope,
      execute: async (command) => {
        sent.push({ operation: command.operation, body: command.body, scope: command.scope })
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: JSON.parse(JSON.stringify(value)),
          observedAt: now,
        } as never
      },
    })
    await port.install('git')
    await port.status({ refresh: true })
    expect(sent).toEqual([
      {
        operation: 'dev.prerequisites.install',
        body: { prerequisiteId: 'git', approved: true },
        scope,
      },
      { operation: 'dev.prerequisites.status', body: { refresh: true }, scope },
    ])
  })

  test('no scope, or a refusal, rejects with a typed error', async () => {
    const offline = runtimePrerequisitePort({
      scope: () => undefined,
      execute: async () => ({}) as never,
    })
    await expect(offline.status()).rejects.toBeInstanceOf(PrerequisiteClientError)
    const refused = runtimePrerequisitePort({
      scope: () => scope,
      execute: async (command) =>
        ({
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            code: 'capability_unavailable',
            retryable: false,
            message: 'no',
            observedAt: now,
          },
        }) as never,
    })
    await expect(refused.install('git')).rejects.toMatchObject({ code: 'capability_unavailable' })
  })
})

function mount(props: Parameters<typeof PrerequisiteList>[0]) {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <PrerequisiteList {...props} />, host)
  flush()
  return { host, dispose: () => (dispose(), host.remove()) }
}

const rowsAt = (percent: number) =>
  prerequisiteRows(
    report([
      status('git', {
        job: { state: 'running', phase: 'downloading', percent, startedAt: now },
      }),
    ]),
    'worktree'
  )

describe('PrerequisiteList', () => {
  test('draws each row with its state and actions, and clicks reach onAction', () => {
    const seen: string[] = []
    const copied: string[] = []
    const rows = prerequisiteRows(
      report([
        status('docker-sandboxes', { reason: 'not_installed' }),
        status('git', { install: { available: false, command: 'sudo apt install git' } }),
      ]),
      'sandbox'
    )
    const { host, dispose } = mount({
      rows,
      onAction: (id, action) => seen.push(`${action} ${id}`),
      copyText: (text) => copied.push(text),
    })
    const row = host.querySelector('[data-prerequisite="docker-sandboxes"]')!
    expect(row.textContent).toContain('Docker Sandboxes')
    expect(row.textContent).toContain('Not installed')
    ;(row.querySelector('[data-prerequisite-action="install"]') as HTMLElement).click()
    ;(row.querySelector('[data-prerequisite-action="defer"]') as HTMLElement).click()
    const git = host.querySelector('[data-prerequisite="git"]')!
    expect(git.querySelector('[data-prerequisite-command]')?.textContent).toBe(
      'sudo apt install git'
    )
    ;(git.querySelector('[data-prerequisite-action="copy"]') as HTMLElement).click()
    expect(seen).toEqual(['install docker-sandboxes', 'defer docker-sandboxes'])
    expect(copied).toEqual(['sudo apt install git'])
    dispose()
  })

  test('a read-only machine shows why and turns every action off', () => {
    const seen: string[] = []
    const { host, dispose } = mount({
      rows: prerequisiteRows(report([status('git')]), 'worktree'),
      onAction: (id, action) => seen.push(`${action} ${id}`),
      readOnlyReason: 'That machine is offline.',
    })
    expect(host.querySelector('[role="note"]')?.textContent).toBe('That machine is offline.')
    const install = host.querySelector('[data-prerequisite-action="install"]') as HTMLButtonElement
    expect(install.disabled).toBe(true)
    install.click()
    expect(seen).toEqual([])
    dispose()
  })

  test('a running install shows progress and only Cancel', () => {
    const { host, dispose } = mount({
      rows: prerequisiteRows(
        report([
          status('git', {
            job: { state: 'running', phase: 'downloading', percent: 55, startedAt: now },
          }),
        ]),
        'worktree'
      ),
      onAction: () => {},
    })
    expect(host.querySelector('[role="progressbar"]')).not.toBeNull()
    expect(
      [...host.querySelectorAll('[data-prerequisite-action]')].map((node) =>
        node.getAttribute('data-prerequisite-action')
      )
    ).toEqual(['cancel'])
    dispose()
  })

  test('a new progress report keeps the focus on Cancel', () => {
    const [rows, setRows] = createSignal(rowsAt(10))
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <PrerequisiteList rows={rows()} onAction={() => {}} />, host)
    flush()
    const cancel = host.querySelector<HTMLElement>('[data-prerequisite-action="cancel"]')!
    cancel.focus()
    setRows(rowsAt(60))
    flush()
    expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('60')
    expect(document.activeElement === cancel).toBe(true)
    dispose()
    host.remove()
  })

  test('pressing Install passes the focus to the Cancel that takes its place', () => {
    const idle = prerequisiteRows(report([status('git', {})]), 'worktree')
    const [rows, setRows] = createSignal(idle)
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(
      () => <PrerequisiteList rows={rows()} onAction={() => setRows(rowsAt(0))} />,
      host
    )
    flush()
    const install = host.querySelector<HTMLElement>('[data-prerequisite-action="install"]')!
    install.focus()
    install.click()
    flush()
    expect(install.isConnected).toBe(false)
    expect(document.activeElement?.getAttribute('data-prerequisite-action')).toBe('cancel')
    dispose()
    host.remove()
  })
})
