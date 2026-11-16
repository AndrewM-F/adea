// The project picker lists a typed directory once and filters the cached names as the person
// types. A listing that failed used to be cached too, so after one transient failure that folder
// never listed again until the picker was closed: leaving the folder and coming back retried
// nothing. The DOM is registered before the components load because Solid's browser build
// decides what it is when imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { ProjectPicker } = await import('../src/sidebar/project-picker')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Project picker browsing', () => {
  test('a folder whose listing failed is listed again when the person comes back to it', async () => {
    const browsed: string[] = []
    let failNext = true
    const execute = async (command: DevCommand): Promise<DevReply> => {
      const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
      if (command.operation === 'dev.project.browse') {
        const partialPath = (command.body as { partialPath: string }).partialPath
        browsed.push(partialPath)
        if (partialPath === '~/work/' && failNext) {
          failNext = false
          return {
            ...base,
            ok: false,
            error: { code: 'unavailable', retryable: true, message: 'Listing failed.' },
          } as DevReply
        }
        return {
          ...base,
          ok: true,
          value: {
            parentPath: `/home/me/${partialPath.slice(2)}`,
            entries: [{ name: 'app', fullPath: `/home/me/${partialPath.slice(2)}app` }],
          },
        } as DevReply
      }
      return { ...base, ok: true, value: { items: [] } } as DevReply
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <ProjectPicker
          scope={SCOPE}
          execute={execute}
          announce={() => undefined}
          initialQuery="~/work/"
          onImported={() => undefined}
          onClose={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(document.body.textContent).toContain('Listing failed.')
    const input = document.querySelector('input') as HTMLInputElement
    typeInto(input, '~/')
    for (let tick = 0; tick < 5; tick += 1) await settle()
    typeInto(input, '~/work/')
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(browsed.filter((path) => path === '~/work/')).toHaveLength(2)
    expect(document.body.textContent).not.toContain('Listing failed.')
    dispose()
  })
})
