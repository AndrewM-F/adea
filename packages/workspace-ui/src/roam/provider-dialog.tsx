// Connecting one provider to Roam, or replacing its key: a pasted key, or the provider's own
// sign-in in the browser. What is typed leaves this window once and is dropped on every outcome.
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { apiKeyProvider } from '@adea-ai/types/model-providers'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamProvider,
  RoamProviderChoice,
  RoamProviderOps,
  RoamProviderSignIn,
} from '@adea-ai/types/roam/providers'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxInput,
  ComboboxItem,
  ComboboxTrigger,
} from '@adea-ai/ui/components/ui/combobox'
import { DialogFooter } from '@adea-ai/ui/components/ui/dialog'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { focusWithAttentionOnMount } from '../focus-attention'
import { ProviderMark } from '../provider-mark'
import { roamProviderErrorText } from './provider-words'
import { webAddress } from './web-address'

/** Without a type the person picks the provider; `replace` is the one whose key this takes over, or
 * whose sign-in with `signIn`. */
export type RoamProviderTarget = Readonly<{ type?: string; replace?: string; signIn?: boolean }>

type Target = Readonly<{ type: string; replace?: string }>
type Working = Extract<RoamProviderSignIn, { state: 'working' }>

const popular = (choice: RoamProviderChoice) =>
  apiKeyProvider(choice.type)?.popular ?? Number.MAX_SAFE_INTEGER

const matches = (name: string, typed: string) =>
  name.toLowerCase().includes(typed.trim().toLowerCase())

export function RoamProviderDialog(props: {
  connection: RoamConnection<RoamProviderOps>
  target: RoamProviderTarget
  present: readonly RoamProvider[]
  onClose: () => void
}) {
  const { connection, target } = untrack(() => ({
    connection: props.connection,
    target: props.target,
  }))
  const [choices, setChoices] = createSignal<readonly RoamProviderChoice[]>()
  const [unread, setUnread] = createSignal(false)
  const [picked, setPicked] = createSignal(target.type)
  const [key, setKey] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [signingIn, setSigningIn] = createSignal(false)
  const asked = new AbortController()
  onCleanup(() => asked.abort())

  const read = () => {
    setUnread(false)
    connection.call('providers.choices', {}, { signal: asked.signal }).then(
      (all) => {
        if (!asked.signal.aborted) setChoices(all)
      },
      () => {
        if (!asked.signal.aborted) setUnread(true)
      }
    )
  }
  onSettled(read)

  /** The well known first, then by name, without those that are here already. */
  const options = createMemo(() => {
    const present = new Set(props.present.map(({ type }) => type))
    return (choices() ?? [])
      .filter(({ type }) => !present.has(type))
      .toSorted((a, b) => popular(a) - popular(b) || a.name.localeCompare(b.name, 'en'))
  })
  const [search, setSearch] = createSignal('')
  const choice = () => choices()?.find(({ type }) => type === picked())
  const goal = (type: string): Target => ({
    type,
    ...(target.replace ? { replace: target.replace } : {}),
  })
  const done = (name: string) => {
    notifySuccess(target.replace ? `${name} updated.` : `${name} connected.`)
    props.onClose()
  }

  // Not the signal: a second press can come before it has settled.
  let running = false
  const save = async ({ type, name }: RoamProviderChoice) => {
    const value = key().trim()
    if (running || !value) return
    running = true
    setBusy(true)
    try {
      await connection.call('providers.setKey', { ...goal(type), key: value })
      if (!asked.signal.aborted) done(name)
    } catch (error) {
      notifyError(`The ${name} key was not saved`, { description: roamProviderErrorText(error) })
    } finally {
      running = false
      setKey('')
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open
      onClose={() => props.onClose()}
      title={
        signingIn()
          ? `Sign in to ${choice()?.name ?? 'the provider'}`
          : target.replace && target.signIn
            ? `Sign in to ${choice()?.name ?? 'the provider'} again`
            : target.replace
              ? `Replace the ${choice()?.name ?? 'provider'} key`
              : target.type && choice()
                ? `Connect ${choice()!.name}`
                : 'Connect a provider'
      }
      description={
        signingIn()
          ? 'Your agents never see the sign-in.'
          : 'Keys and sign-ins stay on this computer.'
      }
    >
      <Show
        when={choices()}
        fallback={
          <Show when={unread()} fallback={<LoadingSkeleton label="Loading providers" count={2} />}>
            <EmptyDescription role="status">The providers could not be read.</EmptyDescription>
            <DialogFooter>
              <Button type="button" onClick={read}>
                Try again
              </Button>
            </DialogFooter>
          </Show>
        }
      >
        <Show
          when={signingIn() ? choice() : undefined}
          fallback={
            <form
              aria-label="Connect a provider"
              autocomplete="off"
              class="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                const current = choice()
                if (current) void save(current)
              }}
            >
              <Show when={!target.type}>
                <div class="flex flex-col gap-2">
                  <Label for="roam-provider-picker">Provider</Label>
                  <Combobox
                    options={[...options()]}
                    optionValue="type"
                    optionTextValue="name"
                    optionLabel="name"
                    value={choice() ?? null}
                    defaultFilter={matches}
                    onInputChange={(typed) => {
                      setSearch(typed)
                      // What is typed now is not the one that was picked before.
                      if (choice() && typed !== choice()?.name) setPicked(undefined)
                    }}
                    onChange={(option: RoamProviderChoice | null) => {
                      if (!option) return
                      setPicked(option.type)
                      setKey('')
                    }}
                    itemComponent={(item) => (
                      <ComboboxItem item={item.item}>
                        <span class="flex min-w-0 items-center gap-2">
                          <ProviderMark
                            providerId={item.item.rawValue.type}
                            name={item.item.rawValue.name}
                          />
                          <span class="truncate">{item.item.rawValue.name}</span>
                        </span>
                      </ComboboxItem>
                    )}
                  >
                    <ComboboxControl class="w-full">
                      <ComboboxInput
                        class="min-w-0"
                        ref={focusWithAttentionOnMount}
                        id="roam-provider-picker"
                        placeholder="Search providers"
                      />
                      <ComboboxTrigger aria-label="Show providers" />
                    </ComboboxControl>
                    <ComboboxContent>
                      <Show when={!options().some(({ name }) => matches(name, search()))}>
                        <EmptyDescription role="status" class="m-3">
                          No provider matches.
                        </EmptyDescription>
                      </Show>
                    </ComboboxContent>
                  </Combobox>
                </div>
              </Show>
              <Show when={choice()?.key}>
                <div class="flex flex-col gap-2">
                  <div class="flex items-center justify-between gap-2">
                    <Label for="roam-provider-key">API key</Label>
                    <Show when={apiKeyProvider(choice()!.type)?.keyUrl}>
                      {(url) => (
                        <a
                          class="text-sm text-muted-foreground underline underline-offset-4"
                          href={url()}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Get a key
                        </a>
                      )}
                    </Show>
                  </div>
                  <Input
                    id="roam-provider-key"
                    ref={focusWithAttentionOnMount}
                    type="password"
                    autocomplete="new-password"
                    spellcheck={false}
                    maxlength={8192}
                    value={key()}
                    onInput={(event) => setKey(event.currentTarget.value)}
                  />
                </div>
              </Show>
              <DialogFooter>
                <Show when={choice()?.signIn}>
                  <Button
                    type="button"
                    variant={choice()?.key ? 'outline' : 'default'}
                    disabled={busy()}
                    onClick={() => {
                      setKey('')
                      setSigningIn(true)
                    }}
                  >
                    Sign in with browser
                  </Button>
                </Show>
                <Show when={!choice() || choice()?.key}>
                  <Button type="submit" disabled={busy() || !choice() || !key().trim()}>
                    <Show when={busy()}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    {target.replace ? 'Replace' : 'Connect'}
                  </Button>
                </Show>
              </DialogFooter>
            </form>
          }
        >
          {(current) => (
            <SignIn
              connection={connection}
              target={goal(current().type)}
              onDone={() => done(current().name)}
              onBack={() => setSigningIn(false)}
            />
          )}
        </Show>
      </Show>
    </ModalDialog>
  )
}

/** What the field asks for. Roam names the question; its own text is not shown. */
function questionOf(prompt: NonNullable<Working['prompt']>): { label: string; hint: string } {
  if (prompt.ask === 'enterpriseAddress')
    return { label: 'Company address', hint: 'Leave it empty if you use github.com.' }
  return {
    label: 'Code or address',
    hint: 'Only if the browser shows one, or ends on a page that doesn’t load.',
  }
}

/** Follows one sign-in in Roam. It ends there too when this goes away. */
function SignIn(props: {
  connection: RoamConnection<RoamProviderOps>
  target: Target
  onDone: () => void
  onBack: () => void
}) {
  const { connection, target } = untrack(() => ({ ...props }))
  const [step, setStep] = createSignal<Working>()
  const [problem, setProblem] = createSignal<string>()
  const [value, setValue] = createSignal('')
  const [opened, setOpened] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  let stop: (() => void) | undefined
  let attempt: string | undefined
  let over = false
  /** Asked for, and Roam has not named the attempt yet. */
  let waiting = false

  const cancel = (id: string) =>
    void connection.call('providers.cancelSignIn', { attempt: id }).catch(() => undefined)
  const fail = (error?: RoamError) => {
    attempt = undefined
    waiting = false
    if (over) return
    setStep(undefined)
    setProblem(roamProviderErrorText(error))
  }
  const begin = () => {
    stop?.()
    attempt = undefined
    waiting = true
    setStep(undefined)
    setProblem(undefined)
    setValue('')
    setOpened(false)
    stop = connection.watch('providers.signIn', target, {
      onEvent: (event) => {
        if (over) {
          if (event.state === 'working') cancel(event.attempt)
          stop?.()
          return
        }
        if (event.state === 'working') {
          if (event.url && !webAddress(event.url)) {
            cancel(event.attempt)
            fail(new RoamError('refused', 'sign_in_address'))
            stop?.()
            return
          }
          attempt = event.attempt
          waiting = false
          setStep(event)
          return
        }
        attempt = undefined
        waiting = false
        over = true
        props.onDone()
      },
      onEnd: fail,
    })
  }
  onSettled(begin)
  onCleanup(() => {
    // Roam goes on with an attempt nobody watches, so an abandoned one is ended here. One that has
    // no name yet is ended by its first event.
    if (attempt) cancel(attempt)
    over = true
    if (!waiting) stop?.()
  })

  const prompt = () => step()?.prompt
  /** A question before there is a page waits for the person; a code is only a way out. */
  const asking = () => {
    const now = prompt()
    return now && (opened() || !step()?.url) ? now : undefined
  }
  const mayBeEmpty = () => prompt()?.ask === 'enterpriseAddress'
  const send = async () => {
    const now = prompt()
    if (!now || sending() || (!value().trim() && !mayBeEmpty())) return
    setSending(true)
    try {
      await connection.call('providers.answerSignIn', {
        prompt: now.prompt,
        value: value().trim(),
      })
      setValue('')
    } catch (error) {
      setProblem(roamProviderErrorText(error))
    } finally {
      setSending(false)
    }
  }

  return (
    <form
      aria-label="Sign in"
      autocomplete="off"
      class="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <Show when={problem()}>
        {(why) => <EmptyDescription role="status">{why()}</EmptyDescription>}
      </Show>
      <Show when={!problem() && !step()?.url && !asking()}>
        <LoadingBar label="Starting the sign-in" />
      </Show>
      <Show when={!problem() && step()?.code}>
        {(code) => (
          <FormField label="Your code" hint="Type it on the page that opens.">
            <Input readonly value={code()} />
          </FormField>
        )}
      </Show>
      <Show when={problem() ? undefined : asking()}>
        {(now) => (
          <FormField label={questionOf(now()).label} hint={questionOf(now()).hint}>
            <Input
              type={now().type === 'secret' ? 'password' : 'text'}
              autocomplete="off"
              spellcheck={false}
              value={value()}
              onInput={(event) => setValue(event.currentTarget.value)}
            />
          </FormField>
        )}
      </Show>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => props.onBack()}>
          Back
        </Button>
        <Show when={problem()}>
          <Button type="button" onClick={begin}>
            Try again
          </Button>
        </Show>
        <Show when={!problem() && asking() && (value().trim() || mayBeEmpty())}>
          <Button type="submit" variant="outline" disabled={sending()}>
            Continue
          </Button>
        </Show>
        <Show when={problem() ? undefined : step()?.url}>
          {(url) => (
            <Button
              as="a"
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setOpened(true)}
            >
              Open sign-in page
            </Button>
          )}
        </Show>
      </DialogFooter>
    </form>
  )
}
