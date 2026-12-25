// Apart from the picker's model, which the Dev sidebar loads at start: this brings in the source
// control wording, which only the open picker needs.
import { describeError, sentenceCase, truncateUntrusted } from '../source-control/remote-model'
import { isRootAlreadyBound } from './project-picker-model'

/**
 * What a refused request says in the picker: a sentence, never the runtime's own terms. `forge`
 * is the one whose repositories were being listed.
 */
export function pickerErrorText(
  failure: Readonly<{ code?: string; message: string }>,
  forge?: 'github' | 'gitlab'
): string {
  if (forge) return sentenceCase(describeError({ error: failure }, forge))
  switch (failure.code) {
    case 'unavailable':
    case 'runtime_node_unavailable':
    case 'workspace_unavailable':
    case 'unauthenticated':
    case 'channel_unauthenticated':
      return 'This machine is not answering. Try again in a moment.'
    case 'capability_denied':
    case 'channel_unauthorized':
    case 'unauthorized':
      return 'This workspace can’t add projects on this machine.'
    case 'unauthorized_root':
    case 'path_denied':
    case 'path_escape':
      return 'ADEA is not allowed to use that folder.'
    case 'not_git_repo':
      return /worktree/.test(failure.message)
        ? 'That folder is a worktree. Pick the main folder of its repository.'
        : 'That folder is not a Git repository ADEA can use.'
  }
  if (isRootAlreadyBound(failure)) return 'Another project already uses that folder.'
  return sentenceCase(truncateUntrusted(failure.message))
}
