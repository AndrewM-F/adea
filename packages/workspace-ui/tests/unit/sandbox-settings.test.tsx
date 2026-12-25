import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SandboxSettings } = await import('../../src/sandbox-settings')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('each sandbox agent has its own switch, so a label toggles only its own', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <SandboxSettings
        source="clone"
        harnesses={[]}
        onSourceChange={() => undefined}
        onHarnessesChange={() => undefined}
      />
    ),
    host
  )
  const switches = [...host.querySelectorAll<HTMLElement>('[data-sandbox-harness]')]
  const ids = switches.map((entry) => entry.querySelector('input')!.id)
  expect(new Set(ids).size).toBe(switches.length)
  expect(switches.map((entry) => entry.querySelector('label')!.getAttribute('for'))).toEqual(ids)
  dispose()
})
