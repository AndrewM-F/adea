import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Input } from '@adea-ai/ui/components/ui/input'
import { createSignal, For, onSettled, Show } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { HomeBackupHistory, WorkspaceHomeBackupService } from './platform'
import { savePortableFile } from './workspace-portable-model'

const MAX_FILE_BYTES = 32 * 1024 * 1024

const failures: Readonly<Record<string, string>> = {
  invalid: 'The passphrase is incorrect or this file is damaged.',
  version: 'This backup format is unsupported. Update ADEA before restoring a newer backup.',
  passphrase: 'Use a passphrase of at least 12 characters and at most 256 bytes.',
  too_large: 'This backup exceeds the supported size.',
  not_empty: 'Restore is available in a fresh Home profile.',
  unavailable: 'Home backup is unavailable. Open the Home on this computer and try again.',
}

/** The shortest passphrase the backup is encrypted with. */
const MIN_PASSPHRASE = 12

export function HomeBackupSettings(props: {
  workspaceId: string
  service: WorkspaceHomeBackupService
}) {
  const [passphrase, setPassphrase] = createSignal('')
  const [file, setFile] = createSignal<File>()
  const [busy, setBusy] = createSignal(false)
  const [status, setStatus] = createSignal<{ text: string; error?: boolean }>()
  // The outcome floats as a toast; a line here pushed the rows under it down.
  createNoticeToast(() => (status()?.error ? status()?.text : undefined), {
    key: 'home-backup-error',
  })
  createNoticeToast(() => (status() && !status()?.error ? status()?.text : undefined), {
    key: 'home-backup-done',
    tone: 'success',
  })
  const [restored, setRestored] = createSignal(false)
  const [history, setHistory] = createSignal<HomeBackupHistory>()
  const [selected, setSelected] = createSignal<string>()

  async function loadHistory() {
    try {
      const workspaceId = props.workspaceId
      const result = await props.service.history(workspaceId)
      if (result.ok && props.workspaceId === workspaceId) setHistory(result.data)
    } catch {
      // An unavailable device does not prevent the Settings pane from opening.
    }
  }

  onSettled(() => void loadHistory())

  const resting = (mode: 'export' | 'restore') =>
    busy() || passphrase().length < MIN_PASSPHRASE || (mode === 'restore' && !file())

  async function run(mode: 'export' | 'restore') {
    if (resting(mode)) return
    const chosen = file()
    if (mode === 'restore' && !chosen) return
    const workspaceId = props.workspaceId
    const secret = passphrase()
    setPassphrase('')
    setStatus(undefined)
    setBusy(true)
    try {
      if (mode === 'export') {
        const result = await props.service.export(workspaceId, secret)
        if (!result.ok) {
          setStatus({ text: failures[result.code] ?? failures.unavailable!, error: true })
          return
        }
        if (props.workspaceId !== workspaceId) return
        savePortableFile('adea-home.adea-backup', result.data.file)
        const omitted = result.data.omittedChats ?? 0
        const blank = result.data.unreadableMessages ?? 0
        const missing = [
          omitted > 0 &&
            `Home backup downloaded without ${omitted} Pi Roam ${omitted === 1 ? 'chat' : 'chats'}. Turn on Pi Roam, let running chats finish, and download it again to include them.`,
          blank > 0 &&
            `${blank} ${blank === 1 ? 'message' : 'messages'} could not be read and ${blank === 1 ? 'is' : 'are'} blank in the backup.`,
        ].filter(Boolean)
        setStatus(
          missing.length === 0
            ? { text: 'Home backup downloaded.' }
            : { text: missing.join(' '), error: true }
        )
        return
      }
      if (chosen!.size > MAX_FILE_BYTES) {
        setStatus({ text: failures.too_large!, error: true })
        return
      }
      const content = await chosen!.text()
      if (props.workspaceId !== workspaceId) return
      const result = await props.service.restore(workspaceId, secret, content)
      if (!result.ok) {
        setStatus({ text: failures[result.code] ?? failures.unavailable!, error: true })
        return
      }
      setFile(undefined)
      setRestored(true)
      setStatus({
        text: `Restored ${result.data.conversations} conversations and ${result.data.sessions} Dev sessions.`,
      })
      await loadHistory()
    } catch {
      setStatus({ text: failures.unavailable!, error: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsSection
      title="Home backup"
      description="Move Home conversations, lead history, and retained Dev transcripts with an encrypted file. Keep the passphrase so you can restore it."
    >
      <SettingsRow label="Backup passphrase" help={`At least ${MIN_PASSPHRASE} characters.`}>
        <Input
          type="password"
          autocomplete="off"
          value={passphrase()}
          minlength={MIN_PASSPHRASE}
          maxlength={256}
          readonly={busy()}
          onInput={(event) => setPassphrase(event.currentTarget.value)}
        />
      </SettingsRow>
      <SettingsRow label="Export Home" help="Downloads one encrypted file from this computer.">
        {/* Not `disabled`: running it clears the passphrase, and it keeps its keyboard focus. */}
        <Button
          aria-disabled={resting('export') ? 'true' : undefined}
          onClick={() => void run('export')}
        >
          Download backup
        </Button>
      </SettingsRow>
      <SettingsRow label="Backup file" help="Choose a backup to restore into a fresh Home.">
        <Input
          type="file"
          disabled={busy()}
          onChange={(event) => setFile(event.currentTarget.files?.[0])}
        />
      </SettingsRow>
      <SettingsRow
        label="Restore Home"
        help="Project folders and running sessions must be connected again."
      >
        <Button
          aria-disabled={resting('restore') ? 'true' : undefined}
          onClick={() => void run('restore')}
        >
          Restore backup
        </Button>
      </SettingsRow>
      <Show when={busy()}>
        <EmptyDescription>
          <Spinner size="inline" label="Working on Home backup" />
        </EmptyDescription>
      </Show>
      <Show when={restored()}>
        <SettingsRow label="Home restored">
          <Button variant="outline" onClick={() => window.location.reload()}>
            Reload Home
          </Button>
        </SettingsRow>
      </Show>
      <For each={history()?.sessions}>
        {(session) => (
          <SettingsRow
            orientation="vertical"
            label={session.title}
            help={history()?.projects.find((project) => project.id === session.projectId)?.name}
          >
            <Button
              variant="outline"
              aria-expanded={selected() === session.id ? 'true' : 'false'}
              onClick={() => setSelected(selected() === session.id ? undefined : session.id)}
            >
              {selected() === session.id ? 'Hide transcript' : 'Show transcript'}
            </Button>
            <Show when={selected() === session.id}>
              <div class="max-h-96 overflow-auto">
                <For each={session.transcript} fallback={<p>No retained transcript.</p>}>
                  {(line) => (
                    <div class="my-2 whitespace-pre-wrap break-words">
                      <p class="font-medium">{line.role === 'user' ? 'You' : 'Assistant'}</p>
                      <p>{line.text}</p>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </SettingsRow>
        )}
      </For>
    </SettingsSection>
  )
}
