import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { RelaySessionApprovalState } from '@adea-ai/api-client/relay-session'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createSignal, onCleanup, onSettled, Show } from 'solid-js'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast, dismissNotice } from '@adea-ai/app-ui/lib/notify'
import { piRelayApproversLine, type PiRelayApprover } from '@adea-ai/types/pi-device-relay'
import { machineRelaySession, relayApprovalCopy, type MachineRelaySession } from './machine-relay'
import { memberCanInvoke, relayAccessChanged } from './machine-selection'
import { visibleInterval } from './visible-interval'

const POLL_MS = 5_000
const HELP =
  'Octy runs on your machines. Any machine that manages this workspace approves each browser or phone once, so ADEA only ever carries encrypted messages.'

/** What a session approved for less than any machine may do, and whether asking again gives more. */
type SessionLimit = Readonly<{ scope: 'content' | 'own'; askable: boolean }>

/** This browser's relay approval: ask your devices, compare codes, and see where it stands. */
export function RelaySessionPanel(props: {
  client: AgentHqApiClient
  workspaceId: string
  /** The session to use; by default this browser's own, kept in IndexedDB. */
  session?: () => Promise<
    Pick<MachineRelaySession, 'identity' | 'approval' | 'requestApproval' | 'trustPrimary'> &
      Partial<Pick<MachineRelaySession, 'approvers'>>
  >
  /**
   * The desktop app, which approves its own session when the machine it runs on manages the
   * workspace: once that approval holds there is nothing to ask, so the section stays hidden. Until
   * then (a fresh or revoked session, or a desktop that does not manage) it shows, so the person
   * can still ask their devices and compare codes.
   */
  hideWhenApproved?: boolean
  /** The section's heading; by default "This browser", or "This app" with `hideWhenApproved`. */
  title?: string
}) {
  const [state, setState] = createSignal<RelaySessionApprovalState | null>(null)
  const [fingerprint, setFingerprint] = createSignal<string>()
  const [asked, setAsked] = createSignal(false)
  const [notice, setNotice] = createSignal<string | null>(null)
  // The relay's trouble stays true until it is fixed, so its toast stays until then too.
  createNoticeToast(notice, { key: 'relay-session-error', persistent: true })
  onCleanup(() => dismissNotice('relay-session-error'))
  const [busy, setBusySignal] = createSignal(false)
  let status: HTMLSpanElement | undefined
  // Asking and confirming can each remove the button that was pressed: focus then goes to the
  // state it led to.
  const setBusy = keepFocusWhile(setBusySignal, () => status)
  const [unreachable, setUnreachable] = createSignal(false)
  // Approved for less than any machine, as a plain member's browser is: reading only (`content`) or
  // their own computers (`own`). `askable` once a new approval would give it more.
  const [limit, setLimit] = createSignal<SessionLimit | false>(false)
  // What this browser could do at the last read, to tell the open pages when it gains access.
  let access: string | undefined
  const [approvers, setApprovers] = createSignal<readonly PiRelayApprover[]>([])
  let session:
    | (Pick<MachineRelaySession, 'identity' | 'approval' | 'requestApproval' | 'trustPrimary'> &
        Partial<Pick<MachineRelaySession, 'approvers' | 'ownMachines'>>)
    | undefined

  async function limitOf(
    keyId: string,
    current: RelaySessionApprovalState
  ): Promise<SessionLimit | false> {
    if (current.state !== 'approved') return false
    const own = current.keyring.entries.find((entry) => entry.senderKeyId === keyId)
    if (!own?.scope) return false
    const members = await props.client
      .listWorkspaceMembers(props.workspaceId)
      .then((read) => read.members)
      .catch(() => [])
    const askable =
      memberCanInvoke(members, own.principalId.replace(/^user:/, '')) ||
      (own.scope === 'content' && (await session?.ownMachines?.().catch(() => false)))
    return { scope: own.scope, askable: askable === true }
  }

  async function refresh() {
    try {
      session ??= await (props.session?.() ?? machineRelaySession(props.client, props.workspaceId))
      const { fingerprint: code, keyId } = await session.identity()
      setFingerprint(code)
      const current = await session.approval()
      const next = await limitOf(keyId, current)
      setState(current)
      setLimit(next)
      const read = `${current.state}:${next ? next.scope : 'all'}`
      if (access !== undefined && access !== read && current.state === 'approved') {
        setAsked(false)
        relayAccessChanged(props.workspaceId)
      }
      access = read
      if (current.state === 'pending' || current.state === 'revoked' || (next && next.askable))
        setApprovers((await session.approvers?.().catch(() => [])) ?? [])
      setNotice(null)
      setUnreachable(false)
    } catch (error) {
      setUnreachable(!(error instanceof Error && error.message === 'RELAY_PRIMARY_CHANGED'))
      setNotice(
        error instanceof Error && error.message === 'RELAY_PRIMARY_CHANGED'
          ? 'The workspace key changed, or someone is trying to impersonate your machines. This browser stopped trusting it. Ask for help before you continue.'
          : 'The relay is unavailable right now.'
      )
    }
  }

  onSettled(() => {
    void refresh()
    // Only while this browser waits on an approval it asked for, so the pane stays quiet otherwise.
    return visibleInterval(() => {
      if (asked() && (state()?.state === 'pending' || askable())) void refresh()
    }, POLL_MS)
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

  const askable = () => {
    const current = limit()
    return current !== false && current.askable
  }
  const readOnly = () => {
    const current = limit()
    return current !== false && current.scope === 'content'
  }
  const statusLabel = () => {
    switch (state()?.state) {
      case 'approved':
        return readOnly() ? 'Read only' : 'Approved'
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
          description={
            unreachable()
              ? undefined
              : relayApprovalCopy(
                  readOnly()
                    ? 'read_only'
                    : limit()
                      ? 'own_machines'
                      : (state()?.state ?? 'unknown')
                )
          }
        >
          <Show
            when={statusLabel()}
            fallback={<Spinner size="inline" label="Checking this browser" />}
          >
            {(label) => (
              <Badge
                ref={(element) => (status = element)}
                variant={state()?.state === 'approved' && !readOnly() ? 'secondary' : 'outline'}
                role="status"
                tabindex={-1}
              >
                {label()}
              </Badge>
            )}
          </Show>
        </SettingsRow>
        <Show when={fingerprint()}>
          {(code) => (
            <SettingsRow
              label="This browser's code"
              help="The machine that approves shows the same code when it asks you."
            >
              <Badge variant="outline" class="h-auto max-w-full whitespace-normal">
                <span class="min-w-0 font-mono wrap-anywhere">{code()}</span>
              </Badge>
            </SettingsRow>
          )}
        </Show>
        <Show when={state()?.state === 'pending' || state()?.state === 'revoked' || askable()}>
          <SettingsRow
            label="Approval"
            description={
              asked()
                ? `${piRelayApproversLine(approvers(), { recovery: false })} Approve only if the codes match. This page updates on its own.`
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
              {asked() ? 'Ask again' : 'Ask my machines'}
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
              label="Workspace code"
              help="Confirm only if this matches the workspace code on the machine that approved you."
            >
              <div class="flex flex-wrap items-center gap-2">
                <Badge variant="outline" class="h-auto max-w-full whitespace-normal">
                  <span class="min-w-0 font-mono wrap-anywhere">
                    {current().primaryFingerprint}
                  </span>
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
