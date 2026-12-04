// Settings › Source control. The branch manager (GitButler, through the Dev Runtime's
// `dev.gitbutler.*` client) and the Worktrees switch. With GitButler installed and Worktrees off,
// every agent session works in the main checkout on its own GitButler branch; with Worktrees on,
// a session can get its own worktree folder. The switch is the `worktrees` workspace preference
// ('auto' | 'on' | 'off'); 'auto' follows GitButler, and Windows always keeps worktrees on.
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { GitButlerClient } from '@adea-ai/dev-view/gitbutler'
import { PathPicker, runtimePathBrowse, type PathBrowse } from '@adea-ai/dev-view/path-picker'
import {
  createGitButlerClient,
  GITBUTLER_CREDITS,
  GitButlerMark,
} from '@adea-ai/dev-view/gitbutler'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { Alert, AlertAction, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Kbd, KbdGroup, platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { effectiveShortcuts, shortcutRows } from '@adea-ai/dev-view/shortcuts'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch as SwitchCase,
} from 'solid-js'

import type { WorkspacePreferences } from './platform'

/** How often an install in progress re-reads the runtime's GitButler status. */
export const GITBUTLER_INSTALL_POLL_MS = 700

/** The calls this panel makes; `createGitButlerClient(devRuntime)` provides them. */
export type SourceControlGitButler = Pick<
  GitButlerClient,
  'status' | 'install' | 'cancelInstall' | 'openApp' | 'authorizeWorktreeFolder' | 'setMetrics'
>

export type SourceControlSettingsProps = {
  /** The desktop runtime's GitButler client; omitted on the web, which has no runtime. */
  gitbutler?: SourceControlGitButler
  worktrees: WorkspacePreferences['worktrees']
  worktreeCopyEnv: boolean
  /** Saves the explicit Worktrees choice; the panel re-reads GitButler status once it settles. */
  onWorktreesChange: (value: 'on' | 'off') => Promise<unknown> | void
  onWorktreeCopyEnvChange: (value: boolean) => Promise<unknown> | void
  /** Where new worktrees go; empty is the default under each project's folder. */
  worktreeFolder: string
  onWorktreeFolderChange: (value: string) => Promise<unknown> | void
  /** The desktop's native folder picker; without it the folder field has no Browse button. */
  pickFolder?: () => Promise<string | null>
  /** Lists folders for the folder field's typeahead (`dev.project.browse`). */
  browse?: PathBrowse
}

export const DEFAULT_WORKTREE_FOLDER = '<project folder>/adea-worktrees/<repo>/<name>'

/** The New worktree chord as the person has it bound (⌘⇧N by default). */
const newWorktreeKeys = (): readonly string[] =>
  shortcutRows(
    effectiveShortcuts().filter((entry) => entry.id === 'dev.new-worktree'),
    platformModifierKey()
  ).at(0)?.keys ?? []

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

/** One line of muted text that never wraps; long values end in an ellipsis. */
function Caption(props: { children: string; mono?: boolean; title?: string }) {
  return (
    <p
      class={cn('truncate text-sm text-muted-foreground', { 'font-mono': props.mono })}
      title={props.title}
    >
      {props.children}
    </p>
  )
}

export function SourceControlSettings(props: SourceControlSettingsProps) {
  const [state, setState] = createSignal<GitButlerState | undefined>()
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [actionError, setActionError] = createSignal<string | null>(null)
  createNoticeToast(actionError, { key: 'source-control-action' })
  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    disposed = true
    clearTimeout(pollTimer)
  })

  /** Shows a reply, toasts a finished install, and keeps polling while one runs. */
  const apply = (next: GitButlerState) => {
    if (disposed) return
    const wasInstalling = state()?.install.state === 'installing'
    setState(next)
    setLoadFailed(false)
    if (
      wasInstalling &&
      next.install.state !== 'installing' &&
      next.gitbutler.state === 'installed'
    )
      toast.success(`GitButler ${next.gitbutler.version} installed`)
    clearTimeout(pollTimer)
    if (next.install.state === 'installing')
      pollTimer = setTimeout(() => void refresh(), GITBUTLER_INSTALL_POLL_MS)
  }

  const refresh = async () => {
    const gitbutler = props.gitbutler
    if (!gitbutler) return
    try {
      apply(await gitbutler.status())
    } catch {
      if (disposed) return
      if (!state()) setLoadFailed(true)
      // A running install keeps being watched through a dropped poll.
      else if (state()?.install.state === 'installing')
        pollTimer = setTimeout(() => void refresh(), GITBUTLER_INSTALL_POLL_MS)
    }
  }

  onSettled(() => void refresh())

  const act = async (run: (gitbutler: SourceControlGitButler) => Promise<GitButlerState>) => {
    const gitbutler = props.gitbutler
    if (!gitbutler || busy()) return
    setBusy(true)
    setActionError(null)
    try {
      apply(await run(gitbutler))
    } catch (error) {
      if (!disposed) setActionError(errorMessage(error, 'GitButler did not respond. Try again.'))
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const install = () => act((gitbutler) => gitbutler.install())
  const cancelInstall = () => act((gitbutler) => gitbutler.cancelInstall())
  const openApp = () => act((gitbutler) => gitbutler.openApp())
  const setMetrics = (choice: 'off' | 'kept') => act((gitbutler) => gitbutler.setMetrics(choice))

  const locked = () => state()?.worktreesLocked === true
  /** The switch as it reads: an explicit choice wins, 'auto' follows the runtime (on without one). */
  const worktreesOn = () => {
    if (locked()) return true
    if (props.worktrees !== 'auto') return props.worktrees === 'on'
    return state()?.worktrees ?? true
  }
  const [savingWorktrees, setSavingWorktrees] = createSignal(false)
  const setWorktrees = async (on: boolean) => {
    if (locked() || savingWorktrees()) return
    setSavingWorktrees(true)
    try {
      await props.onWorktreesChange(on ? 'on' : 'off')
    } catch {
      // The preference saver reverts the switch and reports the failure.
    } finally {
      if (!disposed) setSavingWorktrees(false)
    }
    await refresh()
  }

  const folderLabel = () =>
    props.worktreeFolder ? `${props.worktreeFolder}/<repo>/<name>` : DEFAULT_WORKTREE_FOLDER
  const [changingFolder, setChangingFolder] = createSignal(false)
  const [folderError, setFolderError] = createSignal<string | null>(null)
  /** What the folder field shows while it is typed in, before it is used. */
  const [typedFolder, setTypedFolder] = createSignal<string>()
  /** A typed, listed or natively picked folder → the runtime authorizes it → the canonical path
   *  is saved. */
  const useFolder = async (picked: string) => {
    const gitbutler = props.gitbutler
    if (!gitbutler || changingFolder() || !picked.trim()) return
    setChangingFolder(true)
    setFolderError(null)
    try {
      const canonical = await gitbutler.authorizeWorktreeFolder(picked.trim())
      await props.onWorktreeFolderChange(canonical)
      if (!disposed) setTypedFolder(undefined)
    } catch (error) {
      if (!disposed) setFolderError(errorMessage(error, 'That folder could not be used.'))
    } finally {
      if (!disposed) setChangingFolder(false)
    }
  }

  const installed = () => {
    const gitbutler = state()?.gitbutler
    return gitbutler?.state === 'installed' ? gitbutler : undefined
  }
  const installing = () => {
    const progress = state()?.install
    return progress?.state === 'installing' ? progress : undefined
  }
  const installFailed = () => {
    const progress = state()?.install
    return progress?.state === 'failed' ? progress : undefined
  }

  return (
    <div class="flex flex-col" data-slot="source-control">
      <SettingsSection title="Branch manager" bodyLayout="content">
        <div class="rounded-xl border border-border" data-slot="gitbutler-row">
          <div class="flex items-center gap-3 p-4">
            <GitButlerMark size={20} decorative class="size-5 shrink-0 rounded" />
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-sm font-medium">{'GitButler'}</span>
                <SwitchCase>
                  <Match when={installed()}>
                    {(found) => (
                      <>
                        <Badge variant="outline" size="sm" data-slot="gitbutler-version">
                          {found().version}
                        </Badge>
                        <Badge
                          variant={found().supported ? 'success' : 'warning'}
                          size="sm"
                          data-slot="gitbutler-status"
                        >
                          {found().supported ? 'Ready' : 'Update needed'}
                        </Badge>
                      </>
                    )}
                  </Match>
                  <Match when={state()?.gitbutler.state === 'missing'}>
                    <Badge variant="secondary" size="sm" data-slot="gitbutler-status">
                      Not installed
                    </Badge>
                    <Badge variant="info" size="sm">
                      Recommended
                    </Badge>
                  </Match>
                  <Match when={state()?.gitbutler.state === 'unavailable'}>
                    <Badge variant="secondary" size="sm" data-slot="gitbutler-status">
                      Not available on Windows
                    </Badge>
                  </Match>
                </SwitchCase>
              </div>
              <SwitchCase
                fallback={
                  <Show
                    when={!props.gitbutler || loadFailed()}
                    fallback={<Spinner size="sm" label="Checking GitButler" />}
                  >
                    <Caption>
                      {!props.gitbutler
                        ? 'Available in the ADEA desktop app.'
                        : "GitButler status isn't available right now."}
                    </Caption>
                  </Show>
                }
              >
                <Match when={installed()}>
                  {(found) => (
                    <Caption mono title={found().path}>
                      {found().path}
                    </Caption>
                  )}
                </Match>
                <Match when={state()?.gitbutler.state === 'missing'}>
                  <Caption>Every agent gets its own branch in one checkout.</Caption>
                </Match>
                <Match when={state()?.gitbutler.state === 'unavailable'}>
                  <Caption>Windows keeps worktrees on.</Caption>
                </Match>
              </SwitchCase>
            </div>
            <div class="shrink-0">
              <SwitchCase>
                <Match when={installed()}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy()}
                    onClick={() => void openApp()}
                  >
                    Open GitButler
                  </Button>
                </Match>
                <Match when={state()?.gitbutler.state === 'missing' && !installing()}>
                  <Button type="button" size="sm" disabled={busy()} onClick={() => void install()}>
                    Install
                  </Button>
                </Match>
              </SwitchCase>
            </div>
          </div>
          <Show when={installing()}>
            {(progress) => (
              <div class="flex items-center gap-3 px-4 pb-4" data-slot="gitbutler-install">
                <Progress
                  class="min-w-0 flex-1"
                  aria-label="Installing GitButler"
                  value={progress().percent}
                  maxValue={100}
                  getValueLabel={() => `${progress().percent}%`}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy()}
                  onClick={() => void cancelInstall()}
                >
                  Cancel
                </Button>
              </div>
            )}
          </Show>
        </div>
        <Show when={installed() && state()?.metrics === 'pending'}>
          <Alert variant="info" data-slot="gitbutler-metrics">
            <AlertDescription>GitButler sends usage metrics to GitButler.</AlertDescription>
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy()}
                onClick={() => void setMetrics('kept')}
              >
                Keep
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={busy()}
                onClick={() => void setMetrics('off')}
              >
                Turn off
              </Button>
            </AlertAction>
          </Alert>
        </Show>
        <Show when={installFailed()}>
          {(failed) => (
            <Alert variant="destructive" data-slot="gitbutler-install-failed">
              <AlertDescription>{failed().message}</AlertDescription>
              <AlertAction>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy()}
                  onClick={() => void install()}
                >
                  Try again
                </Button>
              </AlertAction>
            </Alert>
          )}
        </Show>
        <p class="flex gap-3 text-xs text-muted-foreground" data-slot="gitbutler-credits">
          <a
            class="hover:text-foreground hover:underline"
            href={GITBUTLER_CREDITS.repository}
            target="_blank"
            rel="noreferrer"
          >
            GitHub
          </a>
          <a
            class="hover:text-foreground hover:underline"
            href={GITBUTLER_CREDITS.website}
            target="_blank"
            rel="noreferrer"
          >
            gitbutler.com
          </a>
          <a
            class="hover:text-foreground hover:underline"
            href={GITBUTLER_CREDITS.license}
            target="_blank"
            rel="noreferrer"
          >
            {GITBUTLER_CREDITS.licenseName}
          </a>
        </p>
      </SettingsSection>
      <div class="px-5 pb-5">
        <div class="divide-y divide-border rounded-xl border border-border">
          <SettingsRow
            label="Worktrees"
            description={
              worktreesOn()
                ? 'On. Each session can get its own worktree folder.'
                : 'Off. All work stays in the main checkout, on GitButler branches.'
            }
          >
            <Switch
              checked={worktreesOn()}
              disabled={locked() || savingWorktrees()}
              onChange={(checked: boolean) => void setWorktrees(checked)}
              aria-label="Worktrees"
              children={false}
            />
          </SettingsRow>
          <Show when={worktreesOn()}>
            <SettingsRow
              label="New worktree"
              description="Creates a worktree and starts a session."
            >
              {/* The chord as the person has it bound, with the platform's modifier. */}
              <KbdGroup aria-hidden="true">
                <For each={newWorktreeKeys()}>{(key) => <Kbd>{key}</Kbd>}</For>
              </KbdGroup>
            </SettingsRow>
            <SettingsRow label="Worktree folder">
              <div class="flex min-w-0 items-center gap-2">
                <div class="flex min-w-0 flex-col items-end gap-1">
                  {/* The shared path field: folder typeahead, and Browse for the native panel. */}
                  <Show when={props.gitbutler}>
                    <PathPicker
                      class="w-72 max-w-full"
                      size="sm"
                      aria-label="Worktree folder"
                      placeholder="<project folder>/adea-worktrees"
                      value={typedFolder() ?? props.worktreeFolder}
                      disabled={changingFolder()}
                      onValueChange={setTypedFolder}
                      onCommit={(path) => void useFolder(path)}
                      {...(props.browse ? { browse: props.browse } : {})}
                      {...(props.pickFolder ? { pick: props.pickFolder } : {})}
                    />
                  </Show>
                  <span
                    class="block min-w-0 max-w-full truncate font-mono text-xs text-muted-foreground"
                    data-slot="worktree-folder"
                    title={folderLabel()}
                  >
                    {folderLabel()}
                  </span>
                </div>
                <Show when={props.worktreeFolder}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={changingFolder()}
                    onClick={() => void props.onWorktreeFolderChange('')}
                  >
                    Reset
                  </Button>
                </Show>
              </div>
            </SettingsRow>
            <Show when={folderError()}>
              {(message) => (
                <p class="px-4 py-2 text-xs text-destructive" role="alert">
                  {message()}
                </p>
              )}
            </Show>
            <SettingsRow
              label="Copy into new worktrees"
              description=".env, .env.local and .worktreeinclude"
            >
              <Switch
                checked={props.worktreeCopyEnv}
                onChange={(checked: boolean) => void props.onWorktreeCopyEnvChange(checked)}
                aria-label="Copy into new worktrees"
                children={false}
              />
            </SettingsRow>
          </Show>
        </div>
      </div>
    </div>
  )
}

/** The panel over a Dev Runtime: the GitButler client is built from the runtime when there is one. */
export function SourceControlPanel(
  props: Omit<SourceControlSettingsProps, 'gitbutler'> & { runtime?: DevRuntimeService }
) {
  const gitbutler = createMemo(() =>
    props.runtime ? createGitButlerClient(props.runtime) : undefined
  )
  const browse = createMemo(() => runtimePathBrowse(props.runtime))
  return (
    <SourceControlSettings
      gitbutler={gitbutler()}
      worktrees={props.worktrees}
      worktreeCopyEnv={props.worktreeCopyEnv}
      onWorktreesChange={props.onWorktreesChange}
      onWorktreeCopyEnvChange={props.onWorktreeCopyEnvChange}
      worktreeFolder={props.worktreeFolder}
      onWorktreeFolderChange={props.onWorktreeFolderChange}
      {...(props.pickFolder ? { pickFolder: props.pickFolder } : {})}
      {...(browse() ? { browse: browse() } : {})}
    />
  )
}
