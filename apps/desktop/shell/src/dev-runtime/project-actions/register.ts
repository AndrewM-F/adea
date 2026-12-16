// Registrar for repository-defined project actions (`dev.action.*`, adea#396). Every operation is
// bound to one worktree: the envelope's worktree resource must name the body's worktree at its
// live generation, in this host's scope, and the worktree's repository must still be registered.
// Actions run on the host that owns the worktree, so a machine's worktree runs its actions there
// and never falls back to this computer.
import type {
  DevCommand,
  DevError,
  DevOperation,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import type { DevScope } from '../authority'
import type { WorktreeService } from '../worktrees/service'
import type { ActionTarget, ProjectActionsHost } from './host'

function devError(code: DevError['code'], message: string): DevError {
  return { code, retryable: false, message }
}

function mapError(error: unknown): unknown {
  const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown }
  if (candidate && typeof candidate.code === 'string' && typeof candidate.message === 'string')
    return {
      code: candidate.code,
      retryable: candidate.retryable === true,
      message: candidate.message,
    } as DevError
  return error instanceof Error
    ? devError('invalid_state', error.message)
    : devError('invalid_state', 'project action failed')
}

export function registerProjectActionsRuntime(input: {
  authority: ChannelAuthority
  scope: DevScope
  worktrees: WorktreeService
  host: ProjectActionsHost
}): { commands: readonly DevOperation[] } {
  function target(command: DevCommand, worktreeId: string, forRun = false): ActionTarget {
    if (command.resource === undefined)
      throw devError('identity_mismatch', 'operation requires a worktree resource binding')
    if (command.resource.kind !== 'worktree' || command.resource.id !== worktreeId)
      throw devError('identity_mismatch', 'resource does not match the request body')
    const worktree = input.worktrees.getWorktree(input.scope, worktreeId)
    if (command.resource.generation !== worktree.generation)
      throw devError('stale_generation', 'resource generation does not match the worktree record')
    if (forRun && (worktree.archived || worktree.lifecycle !== 'ready'))
      throw devError('invalid_state', 'actions run only in a ready, unarchived worktree')
    const repo = input.worktrees
      .listRepos(input.scope)
      .find((entry) => entry.id === worktree.repoId)
    if (!repo) throw devError('not_found', 'the worktree’s repository is not registered')
    return {
      scope: input.scope,
      worktree: {
        id: worktree.id,
        kind: worktree.kind,
        projectId: worktree.projectId,
        repoId: worktree.repoId,
        canonicalRoot: worktree.canonicalRoot,
        rootIdentity: worktree.rootIdentity,
      },
      repo: { id: repo.id, canonicalRoot: repo.canonicalRoot, rootIdentity: repo.rootIdentity },
    }
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => unknown>> = {
    'dev.action.list': (command) => {
      const body = devOperationDecoders['dev.action.list'].request(command.body)
      return input.host.list(target(command, body.worktreeId as string))
    },
    'dev.action.approve': (command) => {
      const body = devOperationDecoders['dev.action.approve'].request(command.body)
      return input.host.approve(target(command, body.worktreeId as string), {
        manifestDigest: body.manifestDigest as string,
        actionIds: body.actionIds as string[],
        ...(body.worktreeSetup === true ? { worktreeSetup: true } : {}),
      })
    },
    'dev.action.configure': (command) => {
      const body = devOperationDecoders['dev.action.configure'].request(command.body)
      return input.host.configure(target(command, body.worktreeId as string), {
        defaultActionIds: body.defaultActionIds as string[],
        disabledActionIds: body.disabledActionIds as string[],
        worktreeSetup: body.worktreeSetup as 'repository' | 'off',
      })
    },
    'dev.action.run': (command) => {
      const body = devOperationDecoders['dev.action.run'].request(command.body)
      return input.host.run(target(command, body.worktreeId as string, true), {
        actionId: body.actionId as string,
        actionDigest: body.actionDigest as string,
      })
    },
    'dev.action.cancel': (command) => {
      const body = devOperationDecoders['dev.action.cancel'].request(command.body)
      return input.host.cancel(target(command, body.worktreeId as string), body.runId as string)
    },
    'dev.action.runs': (command) => {
      const body = devOperationDecoders['dev.action.runs'].request(command.body)
      return input.host.runs(target(command, body.worktreeId as string))
    },
  }

  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command)
      } catch (error) {
        throw mapError(error)
      }
    })
  }
  return { commands: Object.keys(handlers) as DevOperation[] }
}
