import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import { createChatConversationModel } from '../../../packages/dev-view/src/chat/model'
import { createFirstRunRuntimePort } from '../../../packages/dev-view/src/chat/onboarding'

GlobalRegistrator.register()
const { render } = await import('solid-js/web')
const { FirstRunOnboarding } =
  await import('../../../packages/dev-view/src/chat/onboarding/first-run-onboarding')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const facts = {
  identity: 'signed_in',
  managedPi: { state: 'ready' },
  modelAccess: 'byok',
  projectReady: true,
  agentProfileReady: true,
} as const
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('typed workspace PTY refusal retains mounted first message and does not fall back', async () => {
  const operations: string[] = []
  const service = {
    execute: async (command: { operation: string }) => {
      operations.push(command.operation)
      const common = {
        schemaVersion: 1,
        operation: command.operation,
        requestId: 'fixture',
        observedAt: '2026-01-01T00:00:00.000Z',
      }
      if (command.operation === 'dev.project.list')
        return {
          ...common,
          ok: true,
          value: {
            items: [{ id: 'project', scope, repoIds: ['repo'], lifecycle: 'ready', version: 1 }],
            observedAt: common.observedAt,
          },
        }
      if (command.operation === 'dev.session.create')
        return {
          ...common,
          ok: true,
          value: {
            id: 'session',
            scope,
            projectId: 'project',
            repoId: 'repo',
            worktreeId: 'worktree',
            lifecycle: 'ready',
            archived: false,
            projection: 'structured',
            generation: 1,
            version: 1,
          },
        }
      if (command.operation === 'dev.session.launchDefault')
        return {
          ...common,
          ok: false,
          error: {
            code: 'capability_unavailable',
            retryable: false,
            message: 'workspace-bound terminal credential handoff is temporarily unavailable',
          },
        }
      throw new Error(`unexpected fallback ${command.operation}`)
    },
  }
  const model = createChatConversationModel(service as never, scope)
  const port = createFirstRunRuntimePort(service as never, scope, model, {
    projectId: 'project',
    repoId: 'repo',
    worktreeId: 'worktree',
    agentProfileId: 'profile',
    agentProfileVersion: 1,
  })
  let opened = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  dispose = render(
    () => (
      <FirstRunOnboarding
        facts={facts}
        port={port}
        onAction={() => {}}
        onConversation={() => {
          opened += 1
        }}
      />
    ),
    container
  )
  const text = container.querySelector('textarea')!
  text.value = 'Synthetic first message'
  text.dispatchEvent(new Event('input', { bubbles: true }))
  const start = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Start conversation')
  )!
  start.click()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(text.value).toBe('Synthetic first message')
  expect(opened).toBe(0)
  expect(container.textContent).toContain('The conversation could not start')
  expect(operations).toEqual([
    'dev.project.list',
    'dev.session.create',
    'dev.session.launchDefault',
  ])
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(operations).toEqual([
    'dev.project.list',
    'dev.session.create',
    'dev.session.launchDefault',
  ])
})
