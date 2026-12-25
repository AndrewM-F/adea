// Dev server previews from another machine, from the keyboard: the buttons are disabled while one of
// them works, and Close preview goes away with the preview.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { PeerPreviewPorts } = await import('../src/peers/peer-preview-ports')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const scope = { accountId: 'account', workspaceId: 'workspace', runtimeId: 'runtime' }

test('finding, opening and closing a preview keep the place', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  window.open = () => null
  const asked: string[] = []
  const dispose = render(
    () => (
      <PeerPreviewPorts
        session={
          { scope, machineId: 'rack', sessionId: 'session', worktreeId: 'worktree' } as never
        }
        runtime={
          {
            preferenceScope: () => scope,
            execute: async ({ operation }: { operation: string }) => {
              asked.push(operation)
              // A browser takes focus off a control once it is disabled; happy-dom leaves it there.
              await new Promise((resolve) => requestAnimationFrame(resolve))
              if (document.activeElement?.matches(':disabled')) {
                const passing = document.body.appendChild(document.createElement('input'))
                passing.focus()
                passing.remove()
              }
              return {
                ok: true,
                value: operation.endsWith('ports')
                  ? {
                      items: [
                        {
                          id: 'listener',
                          port: 5173,
                          runtimeSessionId: 'session',
                          scope,
                          owner: 'adea',
                          state: 'observed',
                        },
                      ],
                    }
                  : { id: 'preview', url: 'http://127.0.0.1:4000/' },
              }
            },
          } as never
        }
      />
    ),
    host
  )
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === name)
  const press = async (name: string) => {
    await until(() => button(name)?.disabled === false, name)
    button(name)!.focus()
    button(name)!.click()
  }

  await press('Find dev servers')
  await until(() => Boolean(button('Preview port 5173')), 'the port that was found')
  await until(
    () => document.activeElement === button('Find dev servers'),
    'Find dev servers to have focus again'
  )
  await press('Preview port 5173')
  await until(() => Boolean(button('Close preview')), 'the open preview')
  await until(
    () => document.activeElement === button('Preview port 5173'),
    'the port to have focus again'
  )
  await press('Close preview')
  await until(() => !button('Close preview'), 'the preview to close')
  await until(
    () => document.activeElement === button('Find dev servers'),
    'the button before it to have focus'
  )
  expect(asked).toHaveLength(3)
  dispose()
  host.remove()
})
