// A folded result line builds none of its body: a long session holds many
// collapsed terminal, test, file and task lines, and each used to build its
// Terminal or tree up front. The DOM is registered before the components load
// because Solid's browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
// Another file in the same run may have loaded these components under an earlier happy-dom
// document, so Solid's click delegation is attached to this file's document here.
delegateEvents(['click'])
const { Trace } = await import('@adea-ai/ui/components/ui/trace')
const { ResultLine } = await import('../src/chat/chat-results')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

test('a folded terminal line does not build its output until it is opened', async () => {
  // Only the body reads the colour runs (to build the Terminal's output).
  let bodyBuilds = 0
  const result = {
    type: 'terminal',
    terminalId: 'terminal-1',
    commandId: 'command-1',
    command: 'bun test',
    phase: 'finished',
    status: 'succeeded',
    text: 'unique-output-marker',
    get spans() {
      bodyBuilds += 1
      return []
    },
    cut: false,
    exitCode: 0,
    streams: ['combined'],
  }
  const entry = { type: 'result', id: 'event-1', eventIds: ['event-1'], result }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Trace>
        <ResultLine entry={() => entry as never} live={() => false} />
      </Trace>
    ),
    host
  )
  const trigger = () => host.querySelector<HTMLButtonElement>('[data-entry-id="event-1"] button')
  await until(() => trigger() !== null, 'the folded terminal line')
  // Anything the line builds after mounting is promise work, so it has run by now.
  await promisesSettled()
  expect(host.textContent).toContain('bun test')
  expect(host.textContent).not.toContain('unique-output-marker')
  expect(bodyBuilds).toBe(0)
  trigger()!.click()
  await until(() => host.textContent!.includes('unique-output-marker'), 'the opened output')
  expect(bodyBuilds).toBeGreaterThan(0)
  dispose()
  host.remove()
})
