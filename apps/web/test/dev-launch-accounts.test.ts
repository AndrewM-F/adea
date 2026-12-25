// The account picker of a new conversation: a Sandbox session's harness uses the sign-in inside the
// sandbox, so none of this computer's accounts is offered there.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// The page's module pulls in Solid web components, which need a document at import.
GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { launchAccounts } = await import('../src/components/dev-session-launch')
const { projectChatConversations } = await import('@adea-ai/dev-view/chat')

const SCOPE = { accountId: 'account', workspaceId: 'workspace', runtimeNodeId: 'node' }

test('a Sandbox session offers no account of this computer', () => {
  const account = { id: 'a', family: 'codex', label: 'Work', signedIn: true } as never
  const offered = (executionMode?: string) => {
    // The conversation as the page gets it from the host's session.
    const [conversation] = projectChatConversations({
      scope: SCOPE,
      projects: [
        { id: 'project', scope: SCOPE, repoIds: ['repo'], lifecycle: 'ready', version: 1 },
      ] as never,
      sessions: [
        {
          id: 'session',
          scope: SCOPE,
          projectId: 'project',
          repoId: 'repo',
          worktreeId: 'worktree',
          lifecycle: 'ready',
          archived: false,
          projection: 'structured',
          generation: 1,
          version: 1,
          ...(executionMode ? { executionMode } : {}),
        },
      ] as never,
    }).conversations
    return launchAccounts([account], 'codex', conversation!.executionMode).length
  }
  expect([offered(), offered('worktree'), offered('sandbox')]).toEqual([1, 1, 0])
})
