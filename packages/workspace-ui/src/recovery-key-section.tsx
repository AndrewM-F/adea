// The recovery key in Settings › Machines (adea#322). On a machine that manages the owner's
// devices: make one, or a new one in its place, and see its code once. On a machine waiting for
// approval: type it to approve this machine when none of the approving machines is online.
import { focusWithAttentionOnMount } from './focus-attention'
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { createSignal, onSettled, Show } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { RelayApprovalService, RelayRecoveryKeyStatus } from './platform'
import { deviceChangeNotice } from './runtime-inventory-model'

const HELP =
  'Approves a new machine of yours when none of your approving machines is online. ADEA never sees it.'

/** What a failed recovery key action says. Null when it worked. */
export function recoveryKeyNotice(result: string): string | null {
  switch (result) {
    case 'approved':
    case 'manager':
    case 'done':
      return null
    case 'invalid':
      return 'That is not a recovery key. It has 32 letters and digits.'
    case 'no_match':
      return 'That recovery key does not match this workspace, or it was replaced.'
    case 'not_owner':
      return 'Only the workspace owner’s machines can use or make a recovery key.'
    case 'unavailable':
      return 'Can’t reach ADEA right now. Try again.'
    case 'too_many_managers':
      return 'Too many machines are managers. Stop one managing first.'
    default:
      return deviceChangeNotice(result)
  }
}

/** Settings › Machines on a manager machine: the workspace's recovery key. */
export function RecoveryKeySection(props: {
  workspaceId: string
  status: NonNullable<RelayApprovalService['recoveryKeyStatus']>
  create: NonNullable<RelayApprovalService['createRecoveryKey']>
}) {
  const [status, setStatus] = createSignal<RelayRecoveryKeyStatus | null>(null)
  const [code, setCode] = createSignal<string | null>(null)
  const [confirmingReplace, setConfirmingReplace] = createSignal(false)
  const [working, setWorking] = createSignal(false)
  const [notice, setNotice] = createSignal<string | null>(null)
  createNoticeToast(notice, { key: 'recovery-key-error' })
  const [copied, setCopied] = createSignal(false)
  async function refresh() {
    setStatus(await props.status(props.workspaceId).catch(() => null))
  }
  onSettled(() => {
    void refresh()
  })
  let section: HTMLElement | undefined
  /** Each step replaces the last one's buttons; focus moves on to the first of the new ones. */
  const focusStep = () =>
    focusWhenDrawn(() =>
      section?.querySelector<HTMLElement>(
        '[data-slot="settings-section-body"] button:not(:disabled)'
      )
    )
  async function create() {
    if (working()) return
    setWorking(true)
    setNotice(null)
    setConfirmingReplace(false)
    try {
      const result = await props.create(props.workspaceId)
      if (typeof result === 'object' && result !== null && 'code' in result) {
        setCode(result.code)
        setCopied(false)
      } else setNotice(recoveryKeyNotice(String(result)))
      await refresh()
    } catch {
      setNotice('That did not work. Try again.')
    } finally {
      setWorking(false)
      focusStep()
    }
  }
  async function copy(text: string) {
    setNotice(null)
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch {
      setCopied(false)
      setNotice('Couldn’t copy the key. Select it and copy it.')
    }
  }
  return (
    <Show when={status()?.canCreate || code()}>
      <SettingsSection ref={(element) => (section = element)} title="Recovery key" help={HELP}>
        <Show
          when={code()}
          fallback={
            <SettingsRow
              label={status()?.present ? 'Saved' : 'No recovery key'}
              description={
                status()?.present
                  ? undefined
                  : 'If this is your only approving machine, make one and keep it somewhere safe.'
              }
            >
              <Show
                when={status()?.present}
                fallback={
                  <Button size="sm" disabled={working()} onClick={() => void create()}>
                    Create
                  </Button>
                }
              >
                <Show
                  when={confirmingReplace()}
                  fallback={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={working()}
                      onClick={() => {
                        setConfirmingReplace(true)
                        focusStep()
                      }}
                    >
                      Replace
                    </Button>
                  }
                >
                  <div class="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={working()}
                      onClick={() => {
                        setConfirmingReplace(false)
                        focusStep()
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={working()}
                      onClick={() => void create()}
                    >
                      Replace key
                    </Button>
                  </div>
                </Show>
              </Show>
            </SettingsRow>
          }
        >
          {(shown) => (
            <SettingsRow
              label="Save this key now"
              description="It is shown once. Anyone with it and your sign-in can approve a machine."
            >
              <div class="flex flex-wrap items-center justify-end gap-2">
                <code class="font-mono text-sm select-all" data-testid="recovery-key-code">
                  {shown()}
                </code>
                <Button size="sm" variant="outline" onClick={() => void copy(shown())}>
                  {copied() ? 'Copied' : 'Copy'}
                </Button>
                <span role="status" class="sr-only">
                  {copied() ? 'Recovery key copied' : ''}
                </span>
                <Button
                  size="sm"
                  onClick={() => {
                    setCode(null)
                    focusStep()
                  }}
                >
                  Done
                </Button>
              </div>
            </SettingsRow>
          )}
        </Show>
        <Show when={confirmingReplace()}>
          <EmptyDescription role="status">The old key stops working.</EmptyDescription>
        </Show>
      </SettingsSection>
    </Show>
  )
}

/** On a machine waiting for approval: approve it with the recovery key. */
export function UseRecoveryKey(props: {
  workspaceId: string
  use: NonNullable<RelayApprovalService['useRecoveryKey']>
  /** Shows the field at once, as when every approving machine is offline. */
  open?: boolean
  onApproved?: () => void
}) {
  const [opened, setOpened] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const [working, setWorking] = createSignal(false)
  const [notice, setNotice] = createSignal<string | null>(null)
  createNoticeToast(notice, { key: 'recovery-key-use-error' })
  async function submit() {
    if (working() || !draft().trim()) return
    setWorking(true)
    setNotice(null)
    try {
      const result = await props.use(props.workspaceId, draft())
      const text = recoveryKeyNotice(result)
      if (text) setNotice(text)
      else {
        setDraft('')
        props.onApproved?.()
      }
    } catch {
      setNotice('That did not work. Try again.')
    } finally {
      setWorking(false)
    }
  }
  return (
    <Show
      when={props.open || opened()}
      fallback={
        <div class="flex gap-2 p-4">
          <Button size="sm" variant="outline" onClick={() => setOpened(true)}>
            Use recovery key
          </Button>
        </div>
      }
    >
      <form
        class="flex flex-wrap items-center gap-2 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Input
          ref={(element) => {
            if (opened()) focusWithAttentionOnMount(element)
          }}
          aria-label="Recovery key"
          autocomplete="off"
          spellcheck={false}
          class="min-w-48 flex-1"
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
          value={draft()}
          disabled={working()}
          onInput={(event) => setDraft(event.currentTarget.value)}
        />
        <Button type="submit" size="sm" disabled={working() || !draft().trim()}>
          Approve this computer
        </Button>
      </form>
    </Show>
  )
}
