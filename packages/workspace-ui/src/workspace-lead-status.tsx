import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import type { AgentSummary } from '@adea-ai/types'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { loadWorkspaceLeadSetup, type WorkspaceLeadClient } from './workspace-lead-load'
import { workspaceLeadRevision } from './workspace-lead-revision'
import type { WorkspaceLeadSetup } from './workspace-lead-setup'
import type { WorkspaceLeadPresentation } from './workspace-lead-presentation'

/**
 * Canonical lead setup status for one workspace. A workspace change, a retry, a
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
  /** `rows` lays the status out as Settings rows inside a card; the default is plain lines. */
  layout?: 'lines' | 'rows'
}) {
  const [setup, setSetup] = createSignal<WorkspaceLeadSetup>()
  const [presentation, setPresentation] = createSignal<WorkspaceLeadPresentation>()
  const [attempt, setAttempt] = createSignal(0)
  let token = 0

  createEffect(() => {
    const workspaceId = props.workspaceId
    const client = props.client
    void props.agents
    void attempt()
    void workspaceLeadRevision(workspaceId)
    const request = (token += 1)
    setSetup(undefined)
    setPresentation(undefined)
    loadWorkspaceLeadSetup({
      client,
      workspaceId,
      isCurrent: () => request === token,
      onProvisioned: () => props.onProvisioned?.(),
    }).then(
      (result) => {
        if (result.current && request === token) {
          setSetup(result.setup)
          setPresentation(result.presentation)
        }
      },
      () => {
        if (request === token)
          setSetup({ state: 'unavailable', detail: 'Lead status could not be read. Try again.' })
      }
    )
  })
  onCleanup(() => {
    token += 1
  })

  const actions = (state: WorkspaceLeadSetup['state']) => (
    <>
      <Show when={state === 'provisioning_failed' || state === 'unavailable'}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Try again
        </Button>
      </Show>
      <Show when={state === 'auth_required' && props.onSignIn}>
        <Button type="button" variant="outline" size="sm" onClick={() => props.onSignIn?.()}>
          Sign in
        </Button>
      </Show>
    </>
  )

  if (props.layout === 'rows')
    return (
      <section
        aria-label="Workspace lead"
        class="divide-y divide-border rounded-xl border border-border"
      >
        <Show
          when={setup()}
          fallback={
            <SettingsRow label="Workspace lead">
              <span role="status" class="text-sm text-muted-foreground">
                Checking the workspace lead…
              </span>
            </SettingsRow>
          }
        >
          {(current) => (
            <>
              <SettingsRow label="Workspace lead">
                <div class="flex flex-wrap items-center justify-end gap-2">
                  <span
                    role="status"
                    class="text-sm text-muted-foreground"
                    data-testid="lead-setup-state"
                    data-state={current().state}
                  >
                    {current().detail}
                  </span>
                  {actions(current().state)}
                </div>
              </SettingsRow>
              <Show when={presentation()}>
                {(shown) => (
                  <>
                    <SettingsRow label="Audience" help={shown().audience.detail}>
                      <span
                        class="block max-w-64 text-right text-sm text-muted-foreground"
                        data-testid="lead-audience"
                      >
                        {shown().audience.label}
                      </span>
                    </SettingsRow>
                    <SettingsRow label="Placement">
                      <span
                        class="block max-w-64 text-right text-sm text-muted-foreground"
                        data-testid="lead-placement"
                        data-state={shown().placement.state}
                      >
                        {shown().placement.label}
                      </span>
                    </SettingsRow>
                  </>
                )}
              </Show>
            </>
          )}
        </Show>
      </section>
    )

  return (
    <section aria-label="Workspace lead" class="grid gap-2">
      <Show when={setup()} fallback={<p role="status">Checking the workspace lead…</p>}>
        {(current) => (
          <>
            <p role="status" data-testid="lead-setup-state" data-state={current().state}>
              {current().detail}
            </p>
            <Show when={presentation()}>
              {(shown) => (
                <dl class="grid gap-1" data-testid="lead-presentation">
                  <div>
                    <dt>Audience</dt>
                    <dd data-testid="lead-audience">
                      {shown().audience.label}. {shown().audience.detail}
                    </dd>
                  </div>
                  <div>
                    <dt>Placement</dt>
                    <dd data-testid="lead-placement" data-state={shown().placement.state}>
                      {shown().placement.label}
                    </dd>
                  </div>
                </dl>
              )}
            </Show>
            {actions(current().state)}
          </>
        )}
      </Show>
    </section>
  )
}
