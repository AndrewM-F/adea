// "Pull latest changes" for Adea (Dev): the managed worktree fast-forwards to
// origin/main in place, and the shell then restarts itself or leaves this window to reload.
// The shell refuses outside the managed worktree and refuses a checkout with
// local changes, so the refusal arrives as `ok: false` with the sentence to
// show, never as a discarded edit (see apps/desktop/shell/src/dev-pull.ts).
import { invoke } from './desktop-bridge'

/** The shell's answer: the moved range, or the reason nothing moved. */
export type DevPullResult = {
  ok: boolean
  from?: string
  to?: string
  commits?: number
  installed?: boolean
  message?: string
  /** What the shell restarts by itself once it has answered; `reload` is left to this window. */
  scheduledRestart?: 'none' | 'reload' | 'shell' | 'full'
}

export function pullLatestDev(): Promise<DevPullResult> {
  return invoke<DevPullResult>('desktop_dev_pull')
}

/** How far the managed worktree is behind origin/main; no count when it could not be read. */
export type DevPullStatus = { behind?: number; message?: string }

export function devPullStatus(): Promise<DevPullStatus> {
  return invoke<DevPullStatus>('desktop_dev_pull_status')
}
