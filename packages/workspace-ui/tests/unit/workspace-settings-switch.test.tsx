// Settings follows the workspace it configures: what is typed, loaded or still saving for one
// workspace never shows in, or lands on, the workspace switched to.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { WorkspaceMemoryEntry, WorkspaceSummary } from '@adea-ai/types'

import type { WorkspacePlatformServices } from '../../src/platform'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { WorkspaceSettingsSectionBody } = await import('../../src/workspace-settings-panels')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const summary = (id: string, name: string) => ({ id, name, version: 1 }) as WorkspaceSummary
const studio = summary('studio', 'Studio')
const lab = summary('lab', 'Lab')

function mount(section: 'memory' | 'overrides', services: unknown) {
  const [workspace, setWorkspace] = createSignal(studio)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <WorkspaceSettingsSectionBody
        open
        section={section}
        services={services as WorkspacePlatformServices}
        workspace={workspace()}
      />
    ),
    host
  )
  return { host, switchTo: (next: WorkspaceSummary) => void setWorkspace(next) }
}

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name
  )
const type = async (field: HTMLTextAreaElement, value: string) => {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
}

const note = (workspaceId: string, text: string): WorkspaceMemoryEntry => ({
  id: `${workspaceId}-${text}`,
  workspaceId,
  text,
  source: 'user',
  origin: { kind: 'user' },
  status: 'active',
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
  revision: 1,
})

test('a note typed for one workspace is not offered to the next, which can be used at once', async () => {
  const saving = Promise.withResolvers<WorkspaceMemoryEntry>()
  const memory = {
    list: async (id: string) => ({
      entries: [note(id, `${id} note`)],
      injectionEnabled: true,
      unreadable: 0,
    }),
    create: () => saving.promise,
  }
  const { host, switchTo } = mount('memory', { memory })
  await until(() => host.textContent!.includes('studio note'), 'the first workspace')
  await type(host.querySelector('textarea')!, 'Only for Studio')
  button('Add note')!.click()
  await until(() => host.querySelector('textarea')!.disabled, 'the save')

  switchTo(lab)
  await until(() => host.textContent!.includes('lab note'), 'the second workspace')
  expect(host.querySelector('textarea')!.value).toBe('')
  expect(host.querySelector('textarea')!.disabled).toBe(false)
  saving.resolve(note('studio', 'Only for Studio'))
})

test('Git hosting shows the bindings of the workspace switched to', async () => {
  let active = 'studio'
  const connections = {
    load: async () => ({
      connections: {
        gitHosting: [{ host: `git.${active}.dev`, credentialRefId: 'ref' }],
        harnessAccounts: [],
        availableHarnesses: [],
        version: 1,
      },
      profiles: [],
      credentialRefs: [],
    }),
  }
  const { host, switchTo } = mount('overrides', { connections })
  await until(() => host.textContent!.includes('git.studio.dev'), 'the first workspace')
  active = 'lab'
  switchTo(lab)
  await until(() => host.textContent!.includes('git.lab.dev'), 'the second workspace')
  expect(host.textContent).not.toContain('git.studio.dev')
})
