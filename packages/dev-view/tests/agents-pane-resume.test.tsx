// "Resume as new generation" in the Agents panel did nothing (adea#450): the section never passed
// the pane an action. It now starts the run's agent again and shows the terminal it runs in.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { HarnessStatusSection } = await import('../src/agents/harness-status-section')
type DevUtilityContext = import('../src/utility-context').DevUtilityContext
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

test('Resume reopens the ended run and shows its new terminal', async () => {
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const value =
        command.operation === 'dev.harness.runs'
          ? {
              items: [
                {
                  id: 'run-1',
                  scope: SCOPE,
                  runtimeSessionId: 'session-1',
                  installationId: 'inst-1',
                  agentProfile: { id: 'profile-1', version: 1 },
                  terminalId: 'term-1',
                  nativeConversationId: 'c-1',
                  state: 'completed',
                  generation: 1,
                  version: 1,
                },
              ],
            }
          : command.operation === 'dev.session.list'
            ? { items: [{ id: 'session-1', generation: 1 }] }
            : command.operation === 'dev.session.launchHarness'
              ? { id: 'run-2', terminalId: 'term-2' }
              : { items: [], scope: SCOPE, freshness: [] }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as unknown as DevReply
    },
  }
  const context = () =>
    ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      projectId: 'project-1',
      runtimeSessionId: 'session-1',
      sessionGeneration: 1,
      revision: 1,
    }) as unknown as DevUtilityContext
  const opened: unknown[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <HarnessStatusSection context={context} onOpenSession={(target) => opened.push(target)} />
      </Loading>
    ),
    container
  )
  const button = () =>
    [...container.querySelectorAll('button')].find((item) => item.textContent?.includes('Resume'))
  await until(() => button() !== undefined, 'Resume')
  button()!.click()
  await until(() => opened.length > 0, 'the reopened terminal')
  expect(opened).toEqual([
    { projectId: 'project-1', runtimeSessionId: 'session-1', terminalId: 'term-2', agent: true },
  ])
  expect(
    commands.find((command) => command.operation === 'dev.session.launchHarness')?.body
  ).toMatchObject({ attachTerminal: true, resumeFromHarnessRunId: 'run-1' })
  dispose()
  container.remove()
})
