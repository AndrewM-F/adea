/*
 * GitButler's runtime client: `dev.gitbutler.*` over the authenticated Dev Runtime channel. Replies
 * are decoded strictly; failures surface as `GitButlerClientError` with the runtime's typed code.
 * The Worktrees switch itself is the `worktrees` workspace preference (Settings › Source control);
 * the runtime reports its effective value in `GitButlerState.worktrees`.
 */
import {
  decodeGitButlerState,
  type DevErrorCode,
  type GitButlerState,
  type Scope,
} from '@adea-ai/types/dev-runtime'

import {
  devOperationMetadataFor_dev_gitbutler_cancelInstall,
  devOperationMetadataFor_dev_gitbutler_install,
  devOperationMetadataFor_dev_gitbutler_openApp,
  devOperationMetadataFor_dev_gitbutler_setPreferences,
  devOperationMetadataFor_dev_gitbutler_status,
  devOperationMetadataFor_dev_project_authorizeRoot,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import type { DevRuntimeService } from '../platform'
import { announceGitButlerState } from './state-events'

export class GitButlerClientError extends Error {
  constructor(
    readonly code: DevErrorCode | 'unauthenticated',
    message: string
  ) {
    super(message)
    this.name = 'GitButlerClientError'
  }
}

// Per-operation metadata (not the registry-wide map), so the eager sidebar can use this client.
const operations = {
  status: devOperationMetadataFor_dev_gitbutler_status,
  install: devOperationMetadataFor_dev_gitbutler_install,
  cancelInstall: devOperationMetadataFor_dev_gitbutler_cancelInstall,
  setPreferences: devOperationMetadataFor_dev_gitbutler_setPreferences,
  openApp: devOperationMetadataFor_dev_gitbutler_openApp,
} satisfies Record<string, BoundDevOperationMetadata>
type Operation = keyof typeof operations

export function createGitButlerClient(
  runtime: DevRuntimeService,
  scope: () => Scope | undefined = () => runtime.preferenceScope?.()
) {
  async function execute(
    operation: Operation,
    body: Record<string, unknown> = {}
  ): Promise<GitButlerState> {
    const active = scope()
    if (!active) throw new GitButlerClientError('unauthenticated', 'ADEA is not connected yet.')
    const reply = await runtime.execute(
      buildDevCommandFromMetadata(operations[operation], {
        scope: active,
        body,
        ...(operation !== 'status' ? { idempotencyKey: crypto.randomUUID() } : {}),
      })
    )
    if (!reply.ok) {
      const error = reply.error as { code?: DevErrorCode; message?: string } | undefined
      throw new GitButlerClientError(
        error?.code ?? 'unavailable',
        error?.message ?? 'GitButler failed.'
      )
    }
    const state = decodeGitButlerState(reply.value)
    announceGitButlerState(state)
    return state
  }

  return {
    status: () => execute('status'),
    /** Starts GitButler's official installer; poll `status()` for progress. */
    install: () => execute('install'),
    cancelInstall: () => execute('cancelInstall'),
    skip: () => execute('setPreferences', { consent: 'skipped' }),
    /** Answers the one-time metrics question: 'off' turns GitButler's metrics off. */
    setMetrics: (choice: 'off' | 'kept') => execute('setPreferences', { metrics: choice }),
    openApp: () => execute('openApp'),
    /**
     * Authorizes a folder the user picked as the worktree folder (Settings › Source control), so
     * the runtime may create worktrees under it. Resolves the folder's canonical path.
     */
    async authorizeWorktreeFolder(absolutePath: string): Promise<string> {
      const active = scope()
      if (!active) throw new GitButlerClientError('unauthenticated', 'ADEA is not connected yet.')
      const reply = await runtime.execute(
        buildDevCommandFromMetadata(devOperationMetadataFor_dev_project_authorizeRoot, {
          scope: active,
          body: { absolutePath, label: 'Worktrees' },
          idempotencyKey: crypto.randomUUID(),
        })
      )
      if (!reply.ok) {
        const error = reply.error as { code?: DevErrorCode; message?: string } | undefined
        throw new GitButlerClientError(
          error?.code ?? 'unavailable',
          error?.message ?? 'That folder could not be used.'
        )
      }
      const root = (reply.value as { canonicalRoot?: unknown }).canonicalRoot
      if (typeof root !== 'string' || root.length === 0)
        throw new GitButlerClientError('unavailable', 'That folder could not be used.')
      return root
    },
  }
}

export type GitButlerClient = ReturnType<typeof createGitButlerClient>

/** GitButler's credit links (shown under the GitButler row and in the consent card). */
export const GITBUTLER_CREDITS = Object.freeze({
  repository: 'https://github.com/gitbutlerapp/gitbutler',
  website: 'https://gitbutler.com',
  license: 'https://github.com/gitbutlerapp/gitbutler/blob/master/LICENSE.md',
  licenseName: 'FSL-1.1-MIT',
})
