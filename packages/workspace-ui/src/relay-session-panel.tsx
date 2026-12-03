import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RelaySessionApprovalState } from '@adea-ai/api-client/relay-session'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createSignal, onSettled, Show } from 'solid-js'
import { machineRelaySession, relayApprovalCopy, type MachineRelaySession } from './machine-relay'

const POLL_MS = 5_000
const HELP =
  'Octy runs on your machines. Your main machine approves each browser or phone once, so ADEA only ever carries encrypted messages.'

/** This browser's relay approval: ask the main machine, compare codes, and see where it stands. */
export function RelaySessionPanel(props: {
  client: AgentHqApiClient
  workspaceId: string
  /** The session to use; by default this browser's own, kept in IndexedDB. */
  session?: () => Promise<
    Pick<MachineRelaySession, 'identity' | 'approval' | 'requestApproval' | 'trustPrimary'>
  >
  /**
   * The desktop app, which approves its own session on the main machine it runs on: once that
   * approval holds there is nothing to ask, so the section stays hidden. Until then (a fresh or
   * revoked session, or a desktop that is not the main machine) it shows, so the person can still
   * ask the main machine and compare codes.
   */
  hideWhenApproved?: boolean
  /** The section's heading; by default "This browser", or "This app" with `hideWhenApproved`. */
  title?: string
}) {
  const [state, setState] = createSignal<RelaySessionApprovalState | null>(null)
  const [fingerprint, setFingerprint] = createSignal<string>()
  const [asked, setAsked] = createSignal(false)
  const [notice, setNotice] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [unreachable, setUnreachable] = createSignal(false)
  let session:
    | Pick<MachineRelaySession, 'identity' | 'approval' | 'requestApproval' | 'trustPrimary'>
    | undefined

  async function refresh() {
    try {
      session ??= await (props.session?.() ?? machineRelaySession(props.client, props.workspaceId))
      setFingerprint((await session.identity()).fingerprint)
      setState(await session.approval())
      setNotice(null)
      setUnreachable(false)
    } catch (error) {
      setUnreachable(!(error instanceof Error && error.message === 'RELAY_PRIMARY_CHANGED'))
      setNotice(
        error instanceof Error && error.message === 'RELAY_PRIMARY_CHANGED'
          ? 'Your main machine changed, or someone is trying to impersonate it. This browser stopped trusting it. Ask for help before you continue.'
          : 'The relay is unavailable right now.'
      )
    }
  }

  onSettled(() => {
    void refresh()
    // Only while this browser waits on an approval it asked for, so the pane stays quiet otherwise.
    const timer = setInterval(() => {
      if (asked() && state()?.state === 'pending') void refresh()
    }, POLL_MS)
    return () => clearInterval(timer)
  })

  async function act(work: (current: NonNullable<typeof session>) => Promise<unknown>) {
    if (!session || busy()) return
    setBusy(true)
    try {
      await work(session)
      await refresh()
    } catch {
      setNotice('That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const statusLabel = () => {
    switch (state()?.state) {
      case 'approved':
        return 'Approved'
      case 'confirm_primary':
        return 'Confirm code'
      case 'revoked':
        return 'Removed'
      case 'pending':
        return 'Not approved'
      default:
        return unreachable() ? 'Unavailable' : undefined
    }
  }
  const shown = () =>
    !props.hideWhenApproved || unreachable() || (state() !== null && state()?.state !== 'approved')
  return (
    <Show when={shown()}>
      <SettingsSection
        title={props.title ?? (props.hideWhenApproved ? 'This app' : 'This browser')}
        help={HELP}
      >
        <SettingsRow
          label="Relay approval"
          description={unreachable() ? undefined : relayApprovalCopy(state()?.state ?? 'unknown')}
        >
          <Show when={statusLabel()} fallback={<Spinner size="sm" label="Checking this browser" />}>
            {(label) => (
              <Badge
                variant={state()?.state === 'approved' ? 'secondary' : 'outline'}
                role="status"
              >
                {label()}
              </Badge>
            )}
          </Show>
        </SettingsRow>
        <Show when={notice()}>
          {(text) => <EmptyDescription role="alert">{text()}</EmptyDescription>}
        </Show>
        <Show when={fingerprint()}>
          {(code) => (
            <SettingsRow
              label="This browser's code"
              help="Your main machine shows the same code when it asks you to approve."
            >
              <Badge variant="outline">
                <span class="font-mono">{code()}</span>
              </Badge>
            </SettingsRow>
          )}
        </Show>
        <Show when={state()?.state === 'pending' || state()?.state === 'revoked'}>
          <SettingsRow
            label="Approval"
            description={
              asked()
                ? 'Approve on your main machine if the codes match. This page updates on its own.'
                : undefined
            }
          >
            <Button
              size="sm"
              disabled={busy()}
              onClick={() =>
                void act(async (current) => {
                  await current.requestApproval('Browser')
                  setAsked(true)
                })
              }
            >
              {asked() ? 'Ask again' : 'Ask my main machine'}
            </Button>
          </SettingsRow>
        </Show>
        <Show
          when={(() => {
            const current = state()
            return current?.state === 'confirm_primary' ? current : undefined
          })()}
        >
          {(current) => (
            <SettingsRow
              label="Main machine's code"
              help="Confirm only if this matches the code on your main machine."
            >
              <div class="flex flex-wrap items-center gap-2">
                <Badge variant="outline">
                  <span class="font-mono">{current().primaryFingerprint}</span>
                </Badge>
                <Button
                  size="sm"
                  disabled={busy()}
                  onClick={() => void act((relay) => relay.trustPrimary(current().keyring))}
                >
                  The codes match
                </Button>
              </div>
            </SettingsRow>
          )}
        </Show>
      </SettingsSection>
    </Show>
  )
}
