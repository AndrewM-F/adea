import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import type { AgentSummary } from '@adea-ai/types'
import { ModelPaneNotice, type ModelPaneNoticeTone } from './model-pane-notice'
import { loadWorkspaceLeadSetup, type WorkspaceLeadClient } from './workspace-lead-load'
import { workspaceLeadRevision } from './workspace-lead-revision'
import type { WorkspaceLeadSetup } from './workspace-lead-setup'

/**
 * Canonical lead setup status for one workspace, as at most one short notice in the Agent models
 * pane. A lead that is ready, or that only needs a lead model (the pane's Lead row says so), shows
 * nothing; the state is still carried on `data-state` for tests and tooling. A workspace change, a retry, a
 * lead-relevant change elsewhere, or a change to the roster's agent list (the
 * same query the Agents surface invalidates on profile, presentation, and project
 * saves) starts a new scoped load. An earlier load that settles after that point
 * cannot apply.
 */
export function WorkspaceLeadStatus(props: {
  client: WorkspaceLeadClient
  workspaceId: string
  /** The roster's agent list. Its refetches are the lead's reload signal. */
  agents?: readonly AgentSummary[]
  /** Called after this status provisions the lead, so the roster list can refetch. */
  onProvisioned?: () => void
  onSignIn?: () => void
  /** Hide the notice while the host shows its own, so the pane shows exactly one. */
  suppressNotice?: boolean
  /**
   * Reports whether the lead itself failed (unreadable, not provisioned, signed out). Its own
   * retry is the actionable one, so the host yields a generic load-failure notice to it.
   */
  onFailingChange?: (failing: boolean) => void
}) {
  const [setup, setSetup] = createSignal<WorkspaceLeadSetup>()
  const [attempt, setAttempt] = createSignal(0)
  let token = 0

  createEffect(
    () => {
      const state = setup()?.state
      return state === 'unavailable' || state === 'provisioning_failed' || state === 'auth_required'
    },
    (failing) => {
      props.onFailingChange?.(failing)
    }
  )

  createEffect(
    () => {
      const workspaceId = props.workspaceId
      void props.agents
      void attempt()
      void workspaceLeadRevision(workspaceId)
      return { workspaceId, client: props.client }
    },
    ({ workspaceId, client }) => {
      const request = (token += 1)
      setSetup(undefined)
      loadWorkspaceLeadSetup({
        client,
        workspaceId,
        isCurrent: () => request === token,
        onProvisioned: () => props.onProvisioned?.(),
      }).then(
        (result) => {
          if (result.current && request === token) {
            setSetup(result.setup)
          }
        },
        () => {
          if (request === token)
            setSetup({ state: 'unavailable', detail: 'Lead status could not be read. Try again.' })
        }
      )
    }
  )
  onCleanup(() => {
    token += 1
  })

  return (
    <Show when={setup()}>
      {(current) => (
        <div data-testid="lead-setup-state" data-state={current().state} class="contents">
          <Show when={!props.suppressNotice && leadNotice(current())}>
            {(shown) => (
              <ModelPaneNotice
                tone={shown().tone}
                text={shown().text}
                action={
                  shown().action === 'retry'
                    ? { label: 'Try again', onClick: () => setAttempt((value) => value + 1) }
                    : shown().action === 'sign_in' && props.onSignIn
                      ? { label: 'Sign in', onClick: () => props.onSignIn?.() }
                      : undefined
                }
              />
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}

function leadNotice(
  current: WorkspaceLeadSetup
): { tone: ModelPaneNoticeTone; text: string; action?: 'retry' | 'sign_in' } | null {
  switch (current.state) {
    case 'setup_ready':
    case 'funding_blocked':
      return null
    case 'unavailable':
      return { tone: 'warn', text: 'Couldn’t read the lead’s status.', action: 'retry' }
    case 'provisioning_failed':
      return { tone: 'bad', text: 'Couldn’t set up the lead.', action: 'retry' }
    case 'auth_required':
      return { tone: 'info', text: 'Sign in to set up the lead.', action: 'sign_in' }
    case 'not_permitted':
      return { tone: 'lock', text: current.detail }
    default:
      return { tone: 'warn', text: current.detail }
  }
}
