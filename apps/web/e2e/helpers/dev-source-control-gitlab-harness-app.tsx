import './harness.css'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { render } from '@solidjs/web'

import type { DevRuntimeService } from '../../../../packages/dev-view/src/platform'
import { SourceControlPane } from '../../../../packages/dev-view/src/source-control/source-control-pane'

// The Source control pane over a repository whose origin is a GitLab project in nested groups:
// GitHub disowns the remote, GitLab claims it, Push is a plain `git push` and the section reads
// "Merge request". `?forge=elsewhere` puts origin on a host neither forge claims.
const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const worktreeId = '00000000-0000-4000-8000-000000000004'
const repoId = '00000000-0000-4000-8000-000000000005'
const generation = 3
const rootIdentity = { mtimeNs: '1700000000000000000', size: '4096' }
const observedAt = '2026-01-02T03:04:05.000Z'
const headRef = 'fix/gitlab-merge-requests'
const elsewhere = new URLSearchParams(location.search).get('forge') === 'elsewhere'

const calls: Array<{ operation: string; body: Record<string, unknown>; resource?: string }> = []
let mergeRequestOpen = false

function reply(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt,
  } as DevReply
}

function refuse(command: DevCommand, code: string, message: string): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { code, message, retryable: false },
    observedAt,
  } as DevReply
}

const mergeRequest = () => ({
  id: 'gitlab:group/subgroup/project!12',
  repoId,
  number: 12,
  title: headRef,
  url: 'https://gitlab.com/group/subgroup/project/-/merge_requests/12',
  state: 'open',
  draft: true,
  headRef,
  headSha: 'c'.repeat(40),
  baseRef: 'main',
  baseSha: 'e'.repeat(40),
  crossRepository: false,
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  commitCount: 1,
  labels: [],
  assignees: [],
  requestedReviewers: [],
  reviews: [],
  mergeable: 'mergeable',
  mergeState: 'behind',
  observedAt,
})

const runtime: DevRuntimeService = {
  state: () => ({ status: 'ready' }),
  preferenceScope: () => scope,
  execute: async (command) => {
    calls.push({
      operation: command.operation,
      body: { ...command.body },
      ...(command.resource ? { resource: command.resource.kind } : {}),
    })
    switch (command.operation) {
      case 'dev.worktree.list':
        return reply(command, {
          items: [
            {
              id: worktreeId,
              generation,
              lifecycle: 'ready',
              archived: false,
              rootIdentity,
              headRef,
              repoId,
            },
          ],
        })
      case 'dev.git.status':
        return reply(command, {
          worktreeId,
          headRef,
          headSha: 'c'.repeat(40),
          indexSha: '0'.repeat(40),
          entries: [],
          observedAt,
        })
      case 'dev.git.history':
        return reply(command, { items: [] })
      case 'dev.github.repository':
        return refuse(
          command,
          'remote_host_untrusted',
          'host gitlab.com is not trusted for GitHub operations'
        )
      case 'dev.gitlab.repository':
        if (elsewhere)
          return refuse(command, 'identity_mismatch', 'the remote URL is not a GitLab project URL')
        return reply(command, {
          repoId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'group/subgroup',
          name: 'project',
          fullName: 'group/subgroup/project',
          defaultBranch: 'main',
          url: 'https://gitlab.com/group/subgroup/project',
          visibility: 'private',
          fork: false,
          freshness: 'fresh',
          observedAt,
        })
      case 'dev.gitlab.pullRequestSummaries':
        return reply(command, { items: mergeRequestOpen ? [mergeRequest()] : [] })
      case 'dev.gitlab.createPullRequest':
        mergeRequestOpen = true
        return reply(command, mergeRequest())
      case 'dev.gitlab.checks':
        return reply(command, {
          items: [{ id: '301', name: 'static', status: 'completed', conclusion: 'success' }],
        })
      case 'dev.gitlab.syncBranchPlan':
        return reply(command, { id: 'plan:rebase', digest: 'f'.repeat(64), blockers: [] })
      case 'dev.gitlab.syncBranchCommit':
        return reply(command, { ...mergeRequest(), headSha: 'd'.repeat(40), mergeState: 'clean' })
      case 'dev.git.pushPlan':
        return reply(command, { id: 'plan:push', digest: 'f'.repeat(64), blockers: [] })
      case 'dev.git.pushCommit':
        return reply(command, { repoId, ref: headRef, remoteSha: 'c'.repeat(40) })
      default:
        throw new Error(`Unexpected Source control operation: ${command.operation}`)
    }
  },
}

const root = document.getElementById('harness-root')
if (!root) throw new Error('Source control harness root is missing')

render(
  () => (
    <>
      <SourceControlPane runtime={runtime} worktreeId={worktreeId} />
      <Toaster />
    </>
  ),
  root
)

window.devSourceControlGitLabHarness = { calls: () => calls.map((call) => ({ ...call })) }

declare global {
  interface Window {
    devSourceControlGitLabHarness: {
      calls(): Array<{ operation: string; body: Record<string, unknown>; resource?: string }>
    }
  }
}
