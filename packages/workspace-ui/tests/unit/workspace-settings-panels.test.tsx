// Settings panes keep their rows and workspace identity across unchanged refreshes, while a
// workspace save still reaches the row it changes. The desktop install descriptor is shared too.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, WorkspaceSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { createSignal, flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { MachineOctyBody, WorkspaceSettingsSectionBody, thisInstall } =
  await import('../../src/workspace-settings-panels')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const summary = (patch: Partial<WorkspaceSummary> = {}): WorkspaceSummary => ({
  accent: null,
  canArchive: true,
  canDelete: true,
  canEdit: true,
  deletionPending: false,
  id: 'workspace-1',
  isPersonal: false,
  logo: { kind: 'box' },
  name: 'Studio',
  scene: 'home',
  sortOrder: 0,
  updatedAt: '2026-12-20T00:00:00.000Z',
  version: 1,
  ...patch,
})

const row = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll<HTMLElement>('[data-slot="settings-row"]')].find(
    (item) => item.querySelector('[data-slot="settings-row-label"]')?.textContent?.trim() === label
  )

const lead = (name = 'Octy') => {
  let idReads = 0
  let nameReads = 0
  const value = {
    get id() {
      idReads += 1
      return 'lead-1'
    },
    get name() {
      nameReads += 1
      return name
    },
    isWorkspaceLead: true,
  } as unknown as AgentSummary
  return {
    value,
    reads: () => idReads + nameReads,
    idReads: () => idReads,
    nameReads: () => nameReads,
  }
}

test('one desktop install descriptor is shared for the same version', () => {
  const version = `test-${crypto.randomUUID()}`
  const install = thisInstall({ app: { platform: 'desktop', version } } as never)
  expect(install).toEqual({ kind: 'desktop', version })
  expect(thisInstall({ app: { platform: 'desktop', version } } as never)).toBe(install)
  const next = thisInstall({ app: { platform: 'desktop', version: `${version}-next` } } as never)
  expect(next).not.toBe(install)
  expect(next).toEqual({ kind: 'desktop', version: `${version}-next` })
  expect(thisInstall({ app: { platform: 'web', version } } as never)).toBeUndefined()
  expect(thisInstall({ app: { platform: 'desktop', version: '' } } as never)).toBeUndefined()
  expect(thisInstall(undefined)).toBeUndefined()
})

test('a workspace refresh keeps the identity input and delete row, and a save updates the row in place', () => {
  const [workspace, setWorkspace] = createSignal(summary())
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <WorkspaceSettingsSectionBody
        open
        section="general"
        hosted
        services={{}}
        workspace={workspace()}
        onUpdateWorkspace={() => async () => undefined}
      />
    ),
    host
  )
  flush()

  const nameField = host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')!
  const deleteRow = row(host, 'Delete workspace')!
  expect(nameField.value).toBe('Studio')
  expect(deleteRow.textContent).toContain("Permanent delete isn't available yet.")
  expect(host.textContent).not.toContain('Archived workspaces')

  nameField.focus()
  setWorkspace(summary())
  flush()
  expect(host.querySelector('input[aria-label="Workspace name"]')).toBe(nameField)
  expect(row(host, 'Delete workspace')).toBe(deleteRow)
  expect(document.activeElement).toBe(nameField)

  setWorkspace(summary({ deletionPending: true }))
  flush()
  expect(row(host, 'Delete workspace')).toBe(deleteRow)
  expect(deleteRow.textContent).toContain(
    "Deletion is pending. Permanent delete isn't available yet."
  )

  setWorkspace(summary({ isPersonal: true }))
  flush()
  expect(row(host, 'Delete workspace')).toBeUndefined()
  expect(host.textContent).toContain('Home can’t be archived or deleted.')
  expect(host.querySelector('input[aria-label="Workspace name"]')).toBe(nameField)
})

test('a local Home says it cannot be archived on this computer and lists archived workspaces', () => {
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <WorkspaceSettingsSectionBody
        open
        section="general"
        hosted={false}
        services={{}}
        workspace={summary({ isPersonal: true })}
      />
    ),
    host
  )
  flush()
  expect(host.textContent).toContain(
    'Home can’t be archived or deleted. It lives on this computer.'
  )
  expect(row(host, 'Archived workspaces')?.textContent).toContain('None')
})

test('an unchanged automations refresh keeps the lead card without rereading the lead', async () => {
  const automations = {
    available: async () => true,
    list: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
    background: async () => ({ state: 'running', revision: 1, lead: true, finishing: 0 }),
  }
  const first = lead()
  const [leadValue, setLead] = createSignal(first.value)
  const host = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <MachineOctyBody
        services={{ automations } as never}
        workspace={summary()}
        lead={leadValue()}
      />
    ),
    host
  )
  await promisesSettled()
  await until(() => host.querySelector('[aria-label="Background work"]') !== null, 'the lead card')
  const card = host.querySelector('[aria-label="Background work"]')!
  expect(card.textContent).toContain('Background work on')

  const next = lead()
  setLead(next.value)
  flush()
  await promisesSettled()
  expect(host.querySelector('[aria-label="Background work"]')).toBe(card)
  expect(card.textContent).toContain('Background work on')
  expect(next.idReads()).toBeLessThanOrEqual(1)
  expect(next.nameReads()).toBeLessThanOrEqual(1)
})
