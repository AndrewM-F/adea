/*
 * Set up Adea on an SSH machine: two choices (what to install, how it connects), then the steps,
 * each with its state, a clear error and Retry. Everything runs over the machine's SSH connection,
 * which stays as the machine's management link. Explainers sit behind info buttons.
 */
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { MachineAdeaStep } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { FieldError } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { For, Match, Show, Switch, createEffect, createSignal, createUniqueId } from 'solid-js'
import { createNoticeToast, notifySuccess } from '@adea-ai/app-ui/lib/notify'

import { InfoHint } from './add-machine-picker'
import {
  adeaSetupRowLabel,
  createAdeaSetup,
  isAdeaReturnLink,
  type AdeaSetup,
  type AdeaSetupRowState,
} from './adea-setup'

const ROW_STATE: Readonly<Record<AdeaSetupRowState, { label: string; tone: StatusTone }>> = {
  waiting: { label: 'Waiting', tone: 'neutral' },
  running: { label: 'Working', tone: 'info' },
  done: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
}

const PLATFORM_LABELS = { linux: 'Linux', macos: 'macOS', windows: 'Windows', other: 'Unknown OS' }

const HELP = {
  setup: 'Runs over this SSH connection. SSH stays, to start, stop and update ADEA there.',
  install:
    'ADEA Server runs without a screen. On Windows, SSH setup supports ADEA Server on x64 and the service needs a signed-in Windows user. Install ADEA Desktop from the Windows machine.',
  connect:
    'ADEA Connect goes through your ADEA account: phone, web and Octy reach it, and it can be recovered. Direct pair links only this computer, over Tailscale or your network, with no account.',
  signIn:
    'Open the page, approve the sign-in on this computer, then copy the link the page shows and paste it here.',
} as const

export function AdeaSetupDialog(props: {
  machine: string
  /** What the person calls the machine. */
  title: string
  /** Runs dev.machine.adeaSetup; throws the refusal. */
  run: (body: Record<string, unknown>) => Promise<MachineAdeaStep>
  /** Opens the sign-in page on this computer; by default in the browser. */
  openLink?: (url: string) => void
  onClose: (finished: boolean) => void
}) {
  const setup = createAdeaSetup({ machine: props.machine, run: props.run })
  const close = () => props.onClose(setup.phase() === 'done')
  // The outcome is a toast; the steps above already mark which one failed or that all are done.
  createNoticeToast(() => (setup.phase() === 'failed' ? setup.error() : undefined), {
    key: `adea-setup-error-${props.machine}`,
  })
  let content: HTMLDivElement | undefined
  // Each phase takes away the button that started it. The next thing to do has focus: the sign-in
  // page to open, Retry or Done.
  createEffect(
    () => setup.phase(),
    (phase) => {
      if (phase === 'signIn')
        focusWhenDrawn(() => content?.querySelector<HTMLElement>('form button'))
      else if (phase === 'failed' || phase === 'done')
        focusWhenDrawn(
          () => [...(content?.querySelectorAll<HTMLElement>('[data-adea-setup-next]') ?? [])][0]
        )
    }
  )
  /** The step under way, said as it starts: the list only changes a word per row. */
  const underWay = () => {
    const row = setup.rows().find((entry) => setup.rowState(entry) === 'running')
    return setup.phase() !== 'choose' && row ? adeaSetupRowLabel(row, setup.choice()) : ''
  }
  createEffect(
    () => setup.phase() === 'done',
    (done) => {
      if (!done) return
      const notes = setup.notes().join(' ')
      notifySuccess(`ADEA is set up on ${props.title}.`, {
        key: `adea-setup-done-${props.machine}`,
        ...(notes ? { description: notes } : {}),
      })
    }
  )
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && setup.phase() !== 'running') close()
      }}
    >
      <DialogContent
        ref={(element) => (content = element)}
        size="md"
        class="grid-cols-1"
        data-adea-setup={props.machine}
      >
        <DialogHeader>
          <span class="flex min-w-0 items-center gap-1">
            <DialogTitle class="min-w-0">
              <span class="block truncate leading-tight" title={`Set up ADEA on ${props.title}`}>
                {`Set up ADEA on ${props.title}`}
              </span>
            </DialogTitle>
            <InfoHint label="Set up ADEA" help={HELP.setup} />
          </span>
        </DialogHeader>
        <p class={setup.platform() ? 'text-sm text-muted-foreground' : 'sr-only'} role="status">
          <Show when={setup.platform()}>
            {(platform) => (
              <>
                {[PLATFORM_LABELS[platform().os ?? 'other'], platform().arch]
                  .filter(Boolean)
                  .join(' · ')}
              </>
            )}
          </Show>
        </p>
        <p role="status" class="sr-only">
          {underWay()}
        </p>
        <Show when={setup.phase() === 'choose'} fallback={<AdeaSetupSteps setup={setup} />}>
          <AdeaSetupChoices setup={setup} />
        </Show>
        <Show when={setup.phase() === 'signIn'}>
          <SignInStep setup={setup} {...(props.openLink ? { openLink: props.openLink } : {})} />
        </Show>
        <DialogFooter>
          <Switch>
            <Match when={setup.phase() === 'choose'}>
              <Button type="button" variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button type="button" onClick={() => void setup.start()}>
                Set up
              </Button>
            </Match>
            <Match when={setup.phase() === 'failed'}>
              <Button type="button" variant="ghost" onClick={close}>
                Close
              </Button>
              <Button type="button" data-adea-setup-next onClick={() => void setup.retry()}>
                Retry
              </Button>
            </Match>
            <Match when={setup.phase() === 'done'}>
              <Button type="button" data-adea-setup-next onClick={close}>
                Done
              </Button>
            </Match>
          </Switch>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function AdeaSetupChoices(props: { setup: AdeaSetup }) {
  const choice = () => props.setup.choice()
  return (
    <div class="flex flex-col gap-4">
      <div class="flex flex-col gap-2">
        <span class="flex items-center gap-1">
          <span class="text-sm font-medium">Install</span>
          <InfoHint label="Install" help={HELP.install} />
        </span>
        <RadioGroup
          aria-label="Install"
          value={choice().install}
          onChange={(value) =>
            props.setup.setChoice({ ...choice(), install: value as 'server' | 'desktop' })
          }
        >
          <RadioGroupItem
            variant="card"
            value="server"
            label="ADEA Server"
            description="Recommended"
          />
          <RadioGroupItem variant="card" value="desktop" label="ADEA Desktop" />
        </RadioGroup>
      </div>
      <Show when={choice().install === 'server'}>
        <div class="flex flex-col gap-2">
          <span class="flex items-center gap-1">
            <span class="text-sm font-medium">Connect</span>
            <InfoHint label="Connect" help={HELP.connect} />
          </span>
          <RadioGroup
            aria-label="Connect"
            value={choice().connect}
            onChange={(value) =>
              props.setup.setChoice({ ...choice(), connect: value as 'account' | 'direct' })
            }
          >
            <RadioGroupItem
              variant="card"
              value="account"
              label="ADEA Connect"
              description="Recommended"
            />
            <RadioGroupItem variant="card" value="direct" label="Direct pair" />
          </RadioGroup>
        </div>
      </Show>
    </div>
  )
}

function AdeaSetupSteps(props: { setup: AdeaSetup }) {
  return (
    <ol aria-label="Steps" class="flex flex-col gap-2">
      <For each={props.setup.rows()}>
        {(row) => (
          <li class="flex items-center justify-between gap-3 text-sm" data-adea-setup-row={row}>
            <span class="min-w-0 truncate">{adeaSetupRowLabel(row, props.setup.choice())}</span>
            <StatusChip
              tone={ROW_STATE[props.setup.rowState(row)].tone}
              label={ROW_STATE[props.setup.rowState(row)].label}
            />
          </li>
        )}
      </For>
    </ol>
  )
}

function SignInStep(props: { setup: AdeaSetup; openLink?: (url: string) => void }) {
  const [link, setLink] = createSignal('')
  const [invalid, setInvalid] = createSignal(false)
  const linkId = createUniqueId()
  const open = () => {
    const url = props.setup.authorizeUrl()
    if (!url) return
    if (props.openLink) props.openLink(url)
    else window.open(url, '_blank', 'noopener')
  }
  return (
    <form
      aria-label="Sign in"
      class="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        const sent = props.setup.finishSignIn(link())
        setInvalid(sent === false)
      }}
    >
      <span class="flex items-center gap-1">
        <Button type="button" variant="outline" size="sm" onClick={open}>
          Open sign-in page
        </Button>
        <InfoHint label="Sign in" help={HELP.signIn} />
      </span>
      <Label for={linkId}>Return link</Label>
      <span class="flex items-center gap-2">
        <span class="flex min-w-0 flex-1 flex-col">
          <Input
            id={linkId}
            name="returnLink"
            autocomplete="off"
            spellcheck={false}
            maxlength={4096}
            placeholder="adea://auth/callback?…"
            value={link()}
            onInput={(event) => {
              setLink(event.currentTarget.value)
              setInvalid(false)
            }}
          />
        </span>
        <Button type="submit" size="sm" disabled={!isAdeaReturnLink(link())}>
          Continue
        </Button>
      </span>
      <Show when={invalid()}>
        <FieldError match>Paste the link the sign-in page shows.</FieldError>
      </Show>
    </form>
  )
}
