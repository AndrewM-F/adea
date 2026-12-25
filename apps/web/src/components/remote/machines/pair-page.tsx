import {
  createEffect,
  createSignal,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from 'solid-js'
import { useLocation, useNavigate } from '@tanstack/solid-router'
import { CircleCheck, Smartphone, TriangleAlert } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import {
  askToPair,
  loadPairingWorkspaces,
  pairingSession,
  readPairing,
  readPairingInput,
  type PairingSession,
  type PairingState,
} from '../../../lib/remote-pairing'
import { RemotePage } from '../shell/remote-page'
import { SignedOut } from '../signed-out'

const POLL_MS = 4_000

const REFUSED = {
  expired: 'That code expired. Show a new one on the machine.',
  invalid: 'That is not a pairing code. It has 16 letters and numbers.',
} as const

/**
 * Pairs this phone or browser (adea#429). A machine shows a QR code that opens this page, or its
 * workspace code to type here; then a person approves this phone on that machine. Neither code is a
 * secret and neither lets anyone in by itself.
 */
export function PairPage(props: { workspaceId?: string | undefined }) {
  const navigate = useNavigate()
  const location = useLocation()
  // A scanned link carries its values in the fragment. They are read once, then taken out of the
  // address and the history as soon as the account answers; signing in first still needs them.
  // One can arrive while this page is open: the camera hands it to the app already on this page.
  const [opened, setOpened] = createSignal<ReturnType<typeof readPairingInput>>()
  const [workspaces, { refetch }] = createAsyncResource(loadPairingWorkspaces)
  createEffect(
    () => (workspaces.latest === undefined ? '' : location().hash),
    (hash) => {
      if (!hash) return
      const { origin } = window.location
      const read = readPairingInput(`${origin}/machines/pair#${hash.replace(/^#/, '')}`, origin)
      setOpened(read)
      if (read.state !== 'ok') setNotice(REFUSED[read.state])
      else if (read.workspaceId) setChoice(read.workspaceId)
      void navigate({ to: '/machines/pair', hash: '', replace: true })
    }
  )
  const [choice, setChoice] = createSignal(untrack(() => props.workspaceId) || undefined)
  const [typed, setTyped] = createSignal('')
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: 'remote-pairing' })
  const [pairing, setPairing] = createSignal<PairingState>()
  const [busy, setBusy] = createSignal(false)
  const workspace = () =>
    workspaces.latest?.find((entry) => entry.id === choice()) ??
    (choice() ? undefined : workspaces.latest?.[0])

  let alive = true
  let session: PairingSession | undefined
  let code: string | undefined
  onCleanup(() => (alive = false))

  const look = async () => {
    if (!session || !code) return
    try {
      const next = await readPairing(session, code)
      if (alive) setPairing(next)
    } catch (error) {
      if (!alive) return
      if (error instanceof Error && error.message === 'RELAY_PRIMARY_CHANGED')
        setPairing({ step: 'wrong_workspace' })
      else setNotice('ADEA could not be reached. This page keeps trying.')
    }
  }
  const pair = async (workspaceId: string, workspaceCode: string) => {
    if (busy()) return
    setBusy(true)
    setNotice(undefined)
    try {
      session = await pairingSession(workspaceId)
      code = workspaceCode
      const now = await readPairing(session, workspaceCode)
      if (now.step === 'waiting' || now.step === 'removed') await askToPair(session)
      if (!alive) return
      setPairing(now.step === 'removed' ? { step: 'waiting', ownCode: now.ownCode } : now)
    } catch (error) {
      if (!alive) return
      if (error instanceof Error && error.message === 'RELAY_PRIMARY_CHANGED')
        setPairing({ step: 'wrong_workspace' })
      else setNotice('Pairing did not start. Check your connection and try again.')
    } finally {
      if (alive) setBusy(false)
    }
  }
  // A scanned code names its workspace, so there is nothing left to choose: ask at once.
  createEffect(
    () => ({ list: workspaces.latest, link: opened() }),
    ({ list, link }) => {
      if (!list || link?.state !== 'ok' || !link.workspaceId) return
      setOpened(undefined)
      if (list.some((entry) => entry.id === link.workspaceId))
        void pair(link.workspaceId, link.code)
      else setNotice('This account is not in that workspace. Sign in with the account it uses.')
    }
  )
  onSettled(() => {
    const timer = setInterval(() => {
      if (pairing()?.step === 'waiting' && document.visibilityState === 'visible') void look()
    }, POLL_MS)
    return () => clearInterval(timer)
  })
  const submit = () => {
    const read = readPairingInput(typed(), window.location.origin)
    if (read.state !== 'ok') return setNotice(REFUSED[read.state])
    const target = read.workspaceId ?? workspace()?.id
    if (target) void pair(target, read.code)
  }
  const waiting = () => {
    const now = pairing()
    return now?.step === 'waiting' ? now : undefined
  }
  return (
    <RemotePage title="Pair this device" back="/machines">
      <Switch>
        <Match when={pairing()?.step === 'paired'}>
          <EmptyState
            announceAs="status"
            icon={<CircleCheck aria-hidden="true" />}
            title="Paired"
            detail="This device can reach the machines in this workspace that let it."
            actionLabel="See machines"
            action={() => void navigate({ to: '/machines' })}
          />
        </Match>
        <Match when={pairing()?.step === 'wrong_workspace'}>
          <EmptyState
            announceAs="alert"
            icon={<TriangleAlert aria-hidden="true" />}
            title="The codes do not match"
            detail="The workspace that answered is not the one on your machine’s screen, so this device did not trust it. Check the code. If it is right, stop and ask for help."
            actionLabel="Start again"
            action={() => setPairing(undefined)}
          />
        </Match>
        <Match when={waiting()}>
          {(now) => (
            <div class="flex flex-col items-center gap-4 py-8 text-center">
              <Smartphone class="text-muted-foreground size-8" aria-hidden="true" />
              <h2 class="text-lg font-semibold">Approve this device on your machine</h2>
              <p
                class="font-mono text-xl font-semibold select-text"
                aria-label="This device’s code"
              >
                {now().ownCode}
              </p>
              <p class="text-muted-foreground max-w-sm text-sm">
                Your machine asks whether to let this device in. Approve it there only if it shows
                this code.
              </p>
              <p class="text-muted-foreground flex items-center gap-2 text-sm" role="status">
                <Spinner size="inline" label="Waiting" />
                Waiting for approval
              </p>
            </div>
          )}
        </Match>
        <Match when={workspaces.error instanceof RemoteSignedOutError}>
          <SignedOut detail="Sign in to pair this device." />
        </Match>
        <Match when={workspaces.error}>
          <EmptyState
            announceAs="alert"
            title="Can't load your workspaces"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => refetch()}
          />
        </Match>
        <Match when={!workspaces.latest || busy()}>
          <LoadingSkeleton label="Loading" shape="lines" count={3} />
        </Match>
        <Match when={workspaces.latest}>
          {(list) => (
            <form
              class="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault()
                submit()
              }}
            >
              <ol class="text-muted-foreground flex list-decimal flex-col gap-1 ps-5 text-sm">
                <li>Open ADEA on your computer, then Settings and Machines.</li>
                <li>Choose Pair a phone.</li>
                <li>On a phone, scan the code with its camera. Or type the code here.</li>
              </ol>
              <Show when={list().length > 1}>
                <FormField label="Workspace">
                  <NativeSelect
                    name="pair-workspace"
                    value={workspace()?.id}
                    options={list().map((entry) => ({ value: entry.id, label: entry.name }))}
                    onChange={(event) => setChoice(event.currentTarget.value)}
                  />
                </FormField>
              </Show>
              <FormField label="Workspace code">
                <Input
                  name="pair-code"
                  autocapitalize="characters"
                  autocomplete="off"
                  autocorrect="off"
                  spellcheck={false}
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                  value={typed()}
                  onInput={(event) => setTyped(event.currentTarget.value)}
                />
              </FormField>
              <Button type="submit" size="lg" disabled={!typed().trim() || !workspace()}>
                Pair
              </Button>
            </form>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}
