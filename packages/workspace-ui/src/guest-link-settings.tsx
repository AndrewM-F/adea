// Settings › Workspace › General › Guest links (adea#409 F5): an owner or admin turns guest links
// off for the whole workspace, which stops every open link at once, and reads what happened to the
// workspace's links. The relay answers the policy to owners and admins only; anyone else gets a
// 404 and this section does not draw.
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiGuestShareEvent, ApiGuestSharePolicy } from '@adea-ai/api-client/guest-shares'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { deviceDateFormat } from './device-date-format'

type Relay = Pick<AgentHqApiClient, 'relayJson'>

const policyPath = (workspaceId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/guest-share-policy`

/** The workspace's switch and trail; `hidden` when this person may not see them. */
export async function readGuestLinkPolicy(
  client: Relay,
  workspaceId: string
): Promise<ApiGuestSharePolicy | 'hidden'> {
  try {
    const { policy } = await client.relayJson<{ policy: ApiGuestSharePolicy }>(
      policyPath(workspaceId),
      { method: 'GET' }
    )
    return policy
  } catch (error) {
    if (error instanceof ApiClientError && (error.status === 404 || error.status === 403))
      return 'hidden'
    throw error
  }
}

export async function saveGuestLinkPolicy(
  client: Relay,
  workspaceId: string,
  enabled: boolean
): Promise<ApiGuestSharePolicy> {
  const { policy } = await client.relayJson<{ policy: ApiGuestSharePolicy }>(
    policyPath(workspaceId),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }
  )
  return policy
}

/** A name, or who it was once the account is gone. */
const someone = (name: string | null, opening = false) =>
  name?.trim() || (opening ? 'A former member' : 'a former member')

/** One line of the trail, in words. */
export function guestLinkEventText(event: ApiGuestShareEvent): string {
  const owner = someone(event.ownerName)
  switch (event.kind) {
    case 'created':
      return `${someone(event.ownerName, true)} made a guest link`
    case 'opened':
      return `A guest opened a link from ${owner}`
    case 'revoked':
      if (!event.actorName) return `A link from ${owner} was stopped automatically`
      return event.actorName === event.ownerName
        ? `${event.actorName} revoked a guest link`
        : `${event.actorName} stopped a link from ${owner}`
    case 'closed':
      return `A link from ${owner} closed after opens from other browsers`
    case 'disabled':
      return `${someone(event.actorName, true)} turned guest links off`
    case 'enabled':
      return `${someone(event.actorName, true)} turned guest links on`
  }
}

const when = deviceDateFormat('date-time', { dateStyle: 'medium', timeStyle: 'short' })

export function GuestLinkSettings(props: { client: Relay; workspaceId: string }) {
  const [policy, setPolicy] = createSignal<ApiGuestSharePolicy>()
  const [saving, setSaving] = createSignal(false)

  // Read again for each workspace the panel shows; an answer for one it left is dropped.
  createEffect(
    () => props.workspaceId,
    (workspaceId) => {
      setPolicy(undefined)
      readGuestLinkPolicy(props.client, workspaceId)
        .then((read) => {
          if (read !== 'hidden' && workspaceId === props.workspaceId) setPolicy(read)
        })
        .catch(() => {
          toast.error('Guest link settings could not be read.', { persistent: false })
        })
    }
  )

  const save = async (enabled: boolean) => {
    const workspaceId = props.workspaceId
    setSaving(true)
    try {
      const saved = await saveGuestLinkPolicy(props.client, workspaceId, enabled)
      if (workspaceId === props.workspaceId) setPolicy(saved)
      toast.success(enabled ? 'Guest links are on' : 'Guest links are off', {
        description: enabled
          ? 'Members can share conversations with guests again.'
          : 'Every open guest link in this workspace stopped working.',
      })
    } catch {
      toast.error('Guest links could not be changed. Try again.', { persistent: false })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Show when={policy()}>
      {(current) => (
        <SettingsSection title="Guest links">
          <SettingsRow
            label="Allow guest links"
            help="Members can share a conversation, read-only, with someone outside. Off stops every open link."
          >
            <Switch
              checked={current().enabled}
              disabled={saving()}
              onChange={(checked: boolean) => void save(checked)}
              aria-label="Allow guest links"
              children={false}
            />
          </SettingsRow>
          <SettingsRow
            label="Guest link activity"
            help="Links made, opened and stopped in the last 90 days."
            orientation="vertical"
          >
            <Show
              when={current().events.length > 0}
              fallback={
                <span class="text-sm text-muted-foreground">No guest link activity yet.</span>
              }
            >
              <ul class="flex flex-col gap-1" aria-label="Guest link activity">
                <For each={current().events}>
                  {(event) => (
                    <li class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
                      <span class="min-w-0 flex-1 basis-56 text-sm wrap-anywhere">
                        {guestLinkEventText(event)}
                      </span>
                      <time
                        class="shrink-0 text-sm whitespace-nowrap text-muted-foreground"
                        datetime={event.at}
                      >
                        {when().format(new Date(event.at))}
                      </time>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </SettingsRow>
        </SettingsSection>
      )}
    </Show>
  )
}
