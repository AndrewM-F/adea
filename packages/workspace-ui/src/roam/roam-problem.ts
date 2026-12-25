import { RoamError } from '@adea-ai/types/roam/core'

/** What a failed Roam operation means to the person. `subject` starts the title: "Terminals". */
export function roamProblem(
  error: unknown,
  subject: string
): Readonly<{ title: string; detail: string; retry: boolean }> {
  const code = error instanceof RoamError ? error.code : 'failed'
  switch (code) {
    case 'off':
      return {
        title: `${subject} are off`,
        detail: 'Turn on Roam for this workspace to use them.',
        retry: false,
      }
    case 'unsupported':
      return {
        title: `${subject} don't work with this Roam version`,
        detail: 'Update ADEA to use them again. Nothing was lost.',
        retry: false,
      }
    case 'forbidden':
      return {
        title: `${subject} aren't shared with you`,
        detail: 'Ask the person who owns this chat for access.',
        retry: false,
      }
    case 'not_found':
      return { title: 'This chat is gone', detail: 'It may have been deleted.', retry: false }
    default:
      return {
        title: `${subject} can't be shown right now`,
        detail: "Roam isn't answering on this machine.",
        retry: true,
      }
  }
}

/** One line for an action that failed: what did not happen, then why. */
export function roamActionFailed(error: unknown, failed: string): string {
  const code = error instanceof RoamError ? error.code : 'failed'
  const reason = error instanceof RoamError ? error.reason : undefined
  if (code === 'forbidden' && reason === 'workspace_spend_unavailable') {
    return `${failed}. This chat is paid for by the workspace.`
  }
  switch (code) {
    case 'forbidden':
      return `${failed}. You don't have access.`
    case 'unsupported':
      return `${failed}. This Roam version doesn't support it.`
    case 'unavailable':
      return 'Roam stopped answering. Check whether it went through.'
    case 'too_large':
      return `${failed}. It is too long.`
    default:
      return `${failed}. Try again.`
  }
}
