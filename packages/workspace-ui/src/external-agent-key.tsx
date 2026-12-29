// The connection key of an agent that lives with a provider (#387): what signs it in to Adea, the
// first time and again whenever the provider signed it out. It is hidden behind dots until asked for,
// and shown only on the computer that keeps it.
import type { ApiExternalAgentConnected, ApiExternalAgentLink } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { Check, Copy, Eye, EyeOff } from '@lucide/solid'
import { createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { createCopyFeedback } from '@adea-ai/ui/lib/clipboard'

import type { ExternalAgentService } from './external-agent-connect'

export const KEY_RENEWAL_FAILED = 'Couldn’t get a new key. Try again.'

/** Where a provider's agent takes the key, and where it must never go. */
export const KEY_USE: Readonly<Record<ApiExternalAgentLink['provider'], string>> = {
  grok_bot:
    'If the Bot asks you to sign in, paste this key on ADEA’s page or in Grok’s secret card, never in the chat.',
  openai_dot: 'If ChatGPT asks you to sign in to ADEA, paste this key on ADEA’s page.',
}

/** A value to paste elsewhere, with its copy button; a secret one shows as dots until asked for. */
export function CopyField(props: {
  label: string
  value: string
  secret?: boolean
  onCopy?: () => void
}) {
  const { copied, copy } = createCopyFeedback()
  const [shown, setShown] = createSignal(false)
  const hidden = () => props.secret && !shown()
  return (
    <FormField label={props.label}>
      <div class="flex min-w-0 items-center gap-1.5">
        <Input
          readonly
          type={hidden() ? 'password' : 'text'}
          autocomplete="off"
          value={props.value}
          class="min-w-0 flex-1"
        />
        <Show when={props.secret}>
          <ActionButton
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={`${shown() ? 'Hide' : 'Show'} ${props.label}`}
            tooltip={shown() ? 'Hide' : 'Show'}
            onClick={() => setShown(!shown())}
          >
            <Show when={shown()} fallback={<Eye aria-hidden="true" />}>
              <EyeOff aria-hidden="true" />
            </Show>
          </ActionButton>
        </Show>
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          // The tick is all there is to see: the name says it too.
          aria-label={`${copied() ? 'Copied' : 'Copy'} ${props.label}`}
          tooltip={copied() ? 'Copied' : 'Copy'}
          onClick={() => {
            props.onCopy?.()
            void copy(props.value)
          }}
        >
          <Show when={copied()} fallback={<Copy aria-hidden="true" />}>
            <Check aria-hidden="true" />
          </Show>
        </ActionButton>
      </div>
    </FormField>
  )
}

/** A linked agent's Connection key in its Customize dialog, connected or still waiting. */
export function AgentConnectionKeySection(props: {
  agent: AgentSummary
  service: ExternalAgentService
  /** A new key signed the agent out: it waits again. */
  onRenewed: () => void
}) {
  type Kept = Readonly<{
    /** Absent where this computer has no link of the agent's: its key is on another one. */
    link?: ApiExternalAgentLink
    connector?: ApiExternalAgentConnected['connector']
  }>
  const { agent, service } = untrack(() => ({ agent: props.agent, service: props.service }))
  const [kept, setKept] = createSignal<Kept>()
  const [renewing, setRenewing] = createSignal(false)
  let alive = true
  onCleanup(() => (alive = false))
  onSettled(() => {
    void service
      .link(agent.id)
      .then(async (link) => {
        const connector = await service.connector(agent.id).catch(() => undefined)
        if (alive) setKept({ link, ...(connector ? { connector } : {}) })
      })
      .catch(() => {
        if (alive) setKept({})
      })
  })
  const renew = async () => {
    if (renewing()) return
    setRenewing(true)
    try {
      const connector = await service.renewConnector(agent.id)
      if (alive) setKept((current) => ({ ...current, connector }))
      notifySuccess(
        `Sign ${agent.name} in with the new key, then finish its setup from its card.`,
        {
          key: 'external-agent-key',
        }
      )
      props.onRenewed()
    } catch {
      notifyError(KEY_RENEWAL_FAILED, { key: 'external-agent-key' })
    } finally {
      if (alive) setRenewing(false)
    }
  }
  return (
    <Show when={kept()}>
      {(current) => (
        <section
          class="flex min-w-0 flex-col items-start gap-2"
          aria-label={`${agent.name}'s connection key`}
          data-slot="agent-connection-key"
        >
          <Show
            when={current().connector}
            fallback={<h3 class="text-sm font-medium">Connection key</h3>}
          >
            {(connector) => (
              <div class="w-full">
                <CopyField label="Connection key" secret value={connector().token} />
              </div>
            )}
          </Show>
          <p class="text-xs text-muted-foreground">
            {!current().link
              ? 'The key is on the computer where this agent was connected.'
              : current().connector
                ? KEY_USE[current().link!.provider]
                : 'This computer doesn’t have the key. A new one replaces it.'}
          </p>
          <Show when={current().link}>
            <AlertDialog>
              <AlertDialogTrigger
                as={Button}
                type="button"
                variant="outline"
                size="sm"
                disabled={renewing()}
              >
                <Show when={renewing()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Get a new key
              </AlertDialogTrigger>
              <AlertDialogContent class="grid-cols-1">
                <AlertDialogHeader class="min-w-0">
                  <AlertDialogTitle>Get a new key</AlertDialogTitle>
                  <AlertDialogDescription>
                    The old key stops working and {agent.name} is signed out until you sign it in
                    with the new one. Its chat stays.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel as={Button} type="button" variant="outline">
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction as={Button} type="button" onClick={() => void renew()}>
                    Get a new key
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Show>
        </section>
      )}
    </Show>
  )
}
