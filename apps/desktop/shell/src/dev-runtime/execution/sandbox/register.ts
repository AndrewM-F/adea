// `dev.sandbox.*` (adea#329): a Sandbox session's state and restart, and the guest bridge's reads
// (adea#338). Each names its session; the host resolves the sandbox and its guest folder from
// the session's own record, never from anything the client sends.
import type { DevOperation } from '../../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../../packages/types/src/dev-runtime'
import { SandboxGuestError } from './guest-bridge'
import type { SandboxFileSave } from './guest-file-write'
import type { SandboxGuestOperation } from '../../../../../../../packages/types/src/sandbox-session'
import type { ChannelAuthority } from '../../channel/authority'
import { sandboxDevError, type SandboxSessions } from './sessions'

export function registerSandboxRuntime(
  input: Readonly<{ authority: ChannelAuthority; sessions: SandboxSessions }>
): readonly DevOperation[] {
  const handlers: Partial<Record<DevOperation, (body: unknown) => Promise<unknown>>> = {
    'dev.sandbox.status': async (body) => {
      const decoded = devOperationDecoders['dev.sandbox.status'].request(body)
      return input.sessions.status(decoded.runtimeSessionId as string)
    },
    'dev.sandbox.restart': async (body) => {
      const decoded = devOperationDecoders['dev.sandbox.restart'].request(body)
      return input.sessions.restart(
        decoded.runtimeSessionId as string,
        typeof decoded.expectedGeneration === 'number' ? decoded.expectedGeneration : undefined
      )
    },
    'dev.sandbox.gitIndex': async (body) => {
      const decoded = devOperationDecoders['dev.sandbox.gitIndex'].request(body)
      const action = decoded.action as 'stage' | 'unstage' | 'commit'
      const base = {
        expectedGeneration: decoded.expectedGeneration as number,
        worktreeId: decoded.worktreeId as string,
        expectedIndexSha: decoded.expectedIndexSha as string,
        expectedHeadSha: decoded.expectedHeadSha as string,
        expectedHeadRef: decoded.expectedHeadRef as string,
      }
      if (!/^(?:unborn|[a-f0-9]{40}|[a-f0-9]{64})$/.test(base.expectedHeadSha))
        throw new SandboxGuestError(
          'invalid_state',
          'Refresh the sandbox branch before changing its index.'
        )
      const sessionId = decoded.runtimeSessionId as string
      if (action === 'commit') {
        if (
          decoded.paths !== undefined ||
          typeof decoded.message !== 'string' ||
          !decoded.message.trim()
        )
          throw new SandboxGuestError(
            'invalid_state',
            'A commit needs a message and the staged index.'
          )
        return input.sessions.gitIndex(sessionId, { ...base, action, message: decoded.message })
      }
      if (decoded.message !== undefined || !Array.isArray(decoded.paths) || !decoded.paths.length)
        throw new SandboxGuestError('invalid_state', 'Select files in the sandbox checkout.')
      return input.sessions.gitIndex(sessionId, {
        ...base,
        action,
        paths: decoded.paths as string[],
      })
    },
    'dev.sandbox.saveFile': async (body) => {
      const decoded = devOperationDecoders['dev.sandbox.saveFile'].request(body)
      return input.sessions.saveFile(decoded.runtimeSessionId as string, {
        expectedGeneration: decoded.expectedGeneration as number,
        worktreeId: decoded.worktreeId as string,
        path: decoded.path as string,
        expectedIdentity: decoded.expectedIdentity as SandboxFileSave['expectedIdentity'],
        contentBase64: decoded.contentBase64 as string,
        eolPolicy: decoded.eolPolicy as SandboxFileSave['eolPolicy'],
      })
    },
    'dev.sandbox.guest': async (body) => {
      const decoded = devOperationDecoders['dev.sandbox.guest'].request(body)
      return input.sessions.guest(decoded.runtimeSessionId as string, {
        operation: decoded.read as SandboxGuestOperation,
        ...(typeof decoded.expectedGeneration === 'number'
          ? { expectedGeneration: decoded.expectedGeneration }
          : {}),
        worktreeId: decoded.worktreeId as string,
        ...(decoded.path !== undefined ? { path: decoded.path as string } : {}),
        ...(typeof decoded.offset === 'string' ? { offset: decoded.offset } : {}),
        ...(typeof decoded.length === 'number' ? { length: decoded.length } : {}),
        ...(decoded.query !== undefined ? { query: decoded.query as string } : {}),
        ...(decoded.mode !== undefined
          ? { mode: decoded.mode as 'worktree' | 'staged' | 'commit' }
          : {}),
        ...(decoded.ref !== undefined ? { ref: decoded.ref as string } : {}),
        ...(decoded.includeHidden !== undefined
          ? { includeHidden: decoded.includeHidden as boolean }
          : {}),
        ...(decoded.cursor !== undefined ? { cursor: decoded.cursor as string } : {}),
        ...(decoded.limit !== undefined ? { limit: decoded.limit as number } : {}),
      })
    },
  }
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command.body)
      } catch (error) {
        throw sandboxDevError(error)
      }
    })
  }
  return Object.keys(handlers) as DevOperation[]
}
