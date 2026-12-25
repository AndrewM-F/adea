// Settings › Machines: pair a phone (adea#429). The dialog draws a QR code of a short-lived link to
// Octy's pairing page. The link names this workspace and its public code, nothing else: the phone
// makes its own key and asks, and a person approves it here after comparing the phone's code.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { PHONE_PAIRING_TTL_MS, phonePairingLink } from '@adea-ai/types/phone-pairing'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { createSignal, onCleanup, onSettled, Show } from 'solid-js'

import { machineRelaySession, type MachineRelaySession } from './machine-relay'

/** A QR code as a picture: dark on light, so a camera reads it in every theme. */
function QrCode(props: { data: readonly (readonly boolean[])[]; label: string }) {
  const source = () => {
    const size = props.data.length
    const dark = props.data
      .flatMap((row, y) => row.flatMap((set, x) => (set ? [`M${x} ${y}h1v1h-1z`] : [])))
      .join('')
    return `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${dark}"/></svg>`
    )}`
  }
  return <img src={source()} alt={props.label} class="size-64 max-w-full" />
}

type Session = Pick<MachineRelaySession, 'workspaceCode'>

type Shown = Readonly<{ code: string; qr: readonly (readonly boolean[])[] }>

export function PairPhoneSection(props: {
  client: AgentHqApiClient
  workspaceId: string
  /** The Octy site this account signs in to. */
  origin: string
  session?: () => Promise<Session>
}) {
  const [open, setOpen] = createSignal(false)
  return (
    <SettingsSection title="Phones">
      <SettingsRow label="Pair a phone" description="Reach these machines from Octy on your phone.">
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          Pair…
        </Button>
      </SettingsRow>
      <Show when={open()}>
        <PairPhoneDialog {...props} onClose={() => setOpen(false)} />
      </Show>
    </SettingsSection>
  )
}

function PairPhoneDialog(props: {
  client: AgentHqApiClient
  workspaceId: string
  origin: string
  session?: () => Promise<Session>
  onClose: () => void
}) {
  const [shown, setShown] = createSignal<Shown>()
  const [failed, setFailed] = createSignal<string>()
  createNoticeToast(failed, { key: 'pair-phone' })
  let alive = true
  onCleanup(() => (alive = false))
  const draw = async () => {
    try {
      const session = await (props.session?.() ??
        machineRelaySession(props.client, props.workspaceId))
      const [code, { encode }] = await Promise.all([session.workspaceCode(), import('uqr')])
      if (!alive) return
      if (!code) {
        setFailed('Approve this computer for the workspace first.')
        return
      }
      const link = phonePairingLink(props.origin, {
        workspaceId: props.workspaceId,
        workspaceCode: code,
        expiresAt: Date.now() + PHONE_PAIRING_TTL_MS,
      })
      setFailed(undefined)
      setShown({ code, qr: encode(link, { ecc: 'M', border: 4 }).data })
    } catch {
      if (alive) setFailed('The pairing code could not be made.')
    }
  }
  const retry = () => {
    setFailed(undefined)
    void draw()
  }
  onSettled(() => {
    void draw()
    // A new link before the last one runs out, for as long as the dialog is open.
    const timer = setInterval(() => void draw(), PHONE_PAIRING_TTL_MS - 60_000)
    return () => clearInterval(timer)
  })
  return (
    <ModalDialog open title="Pair a phone" onClose={() => props.onClose()}>
      <div class="flex flex-col items-center gap-4 text-sm">
        <p class="text-muted-foreground">
          Scan this with your phone’s camera, then approve the phone on this computer when both show
          the same code.
        </p>
        <Show
          when={shown()}
          fallback={
            <Show
              when={failed()}
              fallback={
                <LoadingSkeleton
                  label="Making a pairing code"
                  shape="tiles"
                  count={1}
                  class="w-64 max-w-full grid-cols-1 sm:grid-cols-1"
                />
              }
            >
              <Button type="button" size="sm" variant="outline" onClick={retry}>
                Try again
              </Button>
            </Show>
          }
        >
          {(current) => (
            <>
              <QrCode data={current().qr} label="Pairing code for your phone" />
              <div class="flex flex-col items-center gap-1">
                <span class="text-muted-foreground">No camera? Type this workspace code</span>
                <span class="font-mono font-medium">{current().code}</span>
              </div>
            </>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}
