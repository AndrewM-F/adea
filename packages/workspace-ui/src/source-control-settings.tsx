// Settings › Source control. The branch manager (GitButler, through the Dev Runtime's
// `dev.gitbutler.*` client) and what new worktrees get. Whether sessions get worktrees at all is
// the machine's execution mode (Settings › Machines › Execution, adea#325), which replaced the old
// Worktrees switch: Local works in the main checkout (on GitButler branches where GitButler is
// installed), Worktree gives each session its own worktree folder. This panel links there. The
// worktree folder is a path on this computer, so it is part of that machine's Execution page.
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
import { EXECUTION_MODE_LABELS, type ExecutionMode } from '@adea-ai/types/execution-mode'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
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
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch as SwitchCase,
} from 'solid-js'

import type { WorkspacePreferences, WorktreeLocation } from './platform'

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
  /** This computer's default execution mode; null until one is chosen (then `worktrees` holds). */
  executionMode?: ExecutionMode | null
  worktrees: WorkspacePreferences['worktrees']
  /** Undefined until the saved choice is read. */
  worktreeCopyEnv: boolean | undefined
  onWorktreeCopyEnvChange: (value: boolean) => Promise<unknown> | void
  /** Opens Settings › Machines › Execution for this computer. */
  onOpenExecution?: () => void
}

export type WorktreeFolderSettingProps = {
  /** Authorizes the picked folder through the runtime; omitted on the web. */
  gitbutler?: Pick<SourceControlGitButler, 'authorizeWorktreeFolder'>
  /** Where new worktrees go: in the project, in the home folder, or a picked folder. */
  location: WorktreeLocation
  /** The picked folder; empty unless `location` is custom. */
  worktreeFolder: string
  onWorktreeLocationChange: (location: WorktreeLocation, folder: string) => Promise<unknown> | void
  /** The desktop's native folder picker; without it Choose folder… opens a path field. */
  pickFolder?: () => Promise<string | null>
  /** Lists folders for the folder field's typeahead (`dev.project.browse`). */
  browse?: PathBrowse
}

/** The two folders ADEA offers, as the runtime places worktrees in them (./location in the shell). */
const WORKTREE_LOCATION_PATHS: Readonly<Record<Exclude<WorktreeLocation, 'custom'>, string>> = {
  project: '<project>/.adea/worktrees',
  home: '~/.adea/worktrees/<project>',
}

const WORKTREE_LOCATION_LABELS: Readonly<Record<Exclude<WorktreeLocation, 'custom'>, string>> = {
  project: 'In the project',
  home: 'In your home folder',
}

/** The select's last entry: not a location, the action that picks one. */
const CHOOSE_FOLDER = 'choose'

/** The New worktree chord as the person has it bound (⌘⇧N by default). */
const newWorktreeKeys = (): readonly string[] =>
  shortcutRows(
    effectiveShortcuts().filter((entry) => entry.id === 'dev.new-worktree'),
    platformModifierKey()
  ).at(0)?.keys ?? []

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

/** Muted text under a title. A sentence wraps; a path (`mono`) stays on one line with an ellipsis. */
function Caption(props: { children: string; mono?: boolean; title?: string }) {
  return (
    <p
      class={cn('text-sm text-muted-foreground', { 'truncate font-mono': props.mono })}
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

  createEffect(
    () => props.gitbutler,
    () => void refresh()
  )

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

  /** Whether sessions get worktrees here: the execution mode, else the legacy switch. */
  const worktreesOn = () =>
    effectiveWorktreesOn({
      executionMode: props.executionMode ?? null,
      worktrees: props.worktrees,
      ...(state() ? { state: state()! } : {}),
    })
  const modeLabel = () =>
    props.executionMode
      ? EXECUTION_MODE_LABELS[props.executionMode]
      : worktreesOn()
        ? 'Worktree'
        : 'Local'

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
  // A failed install is a toast; the row's own button offers Try again.
  createNoticeToast(() => installFailed()?.message, { key: 'gitbutler-install-failed' })

  return (
    <div class="flex flex-col" data-slot="source-control">
      <SettingsSection title="Branch manager" bodyLayout="content">
        <div class="rounded-xl border border-border" data-slot="gitbutler-row">
          <div class="flex flex-wrap items-center gap-3 p-4">
            <GitButlerMark size={20} decorative class="size-5 shrink-0 rounded" />
            <div class="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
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
                    fallback={<Spinner size="inline" label="Checking GitButler" />}
                  >
                    <Caption>
                      {!props.gitbutler
                        ? 'Available in ADEA Desktop.'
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
            <div class="ms-auto shrink-0">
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
                    {installFailed() ? 'Try again' : 'Install'}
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
          <Show when={installed() && state()?.metrics === 'pending'}>
            <div
              class="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3"
              data-slot="gitbutler-metrics"
            >
              <p class="min-w-0 flex-1 text-sm text-muted-foreground">
                GitButler sends usage metrics to GitButler.
              </p>
              <div class="flex shrink-0 gap-2">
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
              </div>
            </div>
          </Show>
        </div>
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
            label="Execution mode"
            description={`${modeLabel()}. Set per machine in Machines › Execution.`}
          >
            <Show when={props.onOpenExecution}>
              {(open) => (
                <Button type="button" variant="outline" size="sm" onClick={() => open()()}>
                  Open Execution
                </Button>
              )}
            </Show>
          </SettingsRow>
          <Show when={worktreesOn()}>
            <SettingsRow
              label="New worktree"
              description="Creates a worktree and starts a session."
            >
              {/* The chord as the person has it bound, with the platform's modifier. */}
              <KbdGroup role="img" aria-label={newWorktreeKeys().join(' ')}>
                <For each={newWorktreeKeys()}>{(key) => <Kbd>{key}</Kbd>}</For>
              </KbdGroup>
            </SettingsRow>
            <SettingsRow
              label="Copy into new worktrees"
              description=".env, .env.local and .worktreeinclude"
            >
              <Show when={props.worktreeCopyEnv !== undefined}>
                <Switch
                  checked={props.worktreeCopyEnv === true}
                  onChange={(checked: boolean) => void props.onWorktreeCopyEnvChange(checked)}
                  aria-label="Copy into new worktrees"
                  children={false}
                />
              </Show>
            </SettingsRow>
          </Show>
        </div>
      </div>
    </div>
  )
}

/**
 * Whether sessions on this computer get worktrees, on every OS: a chosen execution mode
 * decides (Worktree yes, Local and Sandbox no), else the legacy switch, where 'auto' follows the
 * runtime (on without one).
 */
export function effectiveWorktreesOn(input: {
  executionMode: ExecutionMode | null
  worktrees: WorkspacePreferences['worktrees']
  state?: GitButlerState
}): boolean {
  if (input.executionMode) return input.executionMode === 'worktree'
  if (input.worktrees !== 'auto') return input.worktrees === 'on'
  return input.state?.worktrees ?? true
}

/** The panel over a Dev Runtime: the GitButler client is built from the runtime when there is one. */
export function SourceControlPanel(
  props: Omit<SourceControlSettingsProps, 'gitbutler'> & { runtime?: DevRuntimeService }
) {
  const gitbutler = createMemo(() => {
    // Tracked: Source control can open before the runtime connects, and reads GitButler again then.
    props.runtime?.preferenceScope?.()
    return props.runtime ? createGitButlerClient(props.runtime) : undefined
  })
  return (
    <SourceControlSettings
      gitbutler={gitbutler()}
      executionMode={props.executionMode ?? null}
      worktrees={props.worktrees}
      worktreeCopyEnv={props.worktreeCopyEnv}
      onWorktreeCopyEnvChange={props.onWorktreeCopyEnvChange}
      {...(props.onOpenExecution ? { onOpenExecution: props.onOpenExecution } : {})}
    />
  )
}

/**
 * Where new worktrees go on this computer: inside the project (`.adea/worktrees`, the default, as
 * Claude Code keeps `.claude/worktrees`), in `~/.adea/worktrees` beside ADEA's other files, or a
 * folder the person chooses, which the runtime authorizes before its canonical path is saved.
 * Settings › Machines › Execution shows it for This computer, since the path only means something
 * there.
 */
export function WorktreeFolderSetting(props: WorktreeFolderSettingProps) {
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const custom = () =>
    props.location === 'custom' && props.worktreeFolder ? props.worktreeFolder : ''
  const pattern = () =>
    custom()
      ? `${custom()}/<project>`
      : WORKTREE_LOCATION_PATHS[props.location === 'home' ? 'home' : 'project']
  const [changingFolder, setChangingFolder] = createSignal(false)
  const [folderError, setFolderError] = createSignal<string | null>(null)
  createNoticeToast(folderError, { key: 'worktree-folder-error' })
  /** The typed path field, shown after Choose folder… where there is no native picker. */
  const [typing, setTyping] = createSignal(false)
  const [typedFolder, setTypedFolder] = createSignal<string>()
  const useFolder = async (picked: string) => {
    const gitbutler = props.gitbutler
    if (!gitbutler || changingFolder() || !picked.trim()) return
    setChangingFolder(true)
    setFolderError(null)
    try {
      const canonical = await gitbutler.authorizeWorktreeFolder(picked.trim())
      await props.onWorktreeLocationChange('custom', canonical)
      if (!disposed) {
        setTypedFolder(undefined)
        setTyping(false)
      }
    } catch (error) {
      if (!disposed) setFolderError(errorMessage(error, 'That folder could not be used.'))
    } finally {
      if (!disposed) setChangingFolder(false)
    }
  }
  const choose = async (value: string) => {
    setFolderError(null)
    if (value === 'project' || value === 'home') {
      setTyping(false)
      await props.onWorktreeLocationChange(value, '')
      return
    }
    if (value === 'custom') return
    // Choose folder…: the native panel where there is one, else the path field.
    if (!props.pickFolder) {
      setTyping(true)
      return
    }
    let picked: string | null
    try {
      picked = await props.pickFolder()
    } catch {
      // No picker could open (a Linux desktop without a file chooser).
      if (!disposed) setTyping(true)
      return
    }
    if (picked && !disposed) await useFolder(picked)
  }
  const options = () => [
    ...(['project', 'home'] as const).map((value) => ({
      value,
      label: `${WORKTREE_LOCATION_LABELS[value]} · ${WORKTREE_LOCATION_PATHS[value]}`,
    })),
    ...(custom() ? [{ value: 'custom', label: custom() }] : []),
    { value: CHOOSE_FOLDER, label: 'Choose folder…' },
  ]
  /** The select shows the stored location; Choose folder… never stays selected. */
  const selected = () => (custom() ? 'custom' : props.location === 'home' ? 'home' : 'project')
  return (
    <>
      <SettingsRow
        label="Worktree location"
        help="Where new worktrees go on this computer. In the project, ADEA adds .adea/ to the repository's info/exclude so it never shows as a change."
      >
        <div class="flex min-w-0 flex-col items-end gap-1">
          <NativeSelect
            aria-label="Worktree location"
            size="sm"
            class="w-72 max-w-full"
            value={selected()}
            options={options()}
            disabled={changingFolder() || !props.gitbutler}
            onChange={(event) => {
              const select = event.currentTarget
              const value = select.value
              // Choose folder… is an action: the select falls back to the stored location.
              if (value === CHOOSE_FOLDER) select.value = selected()
              void choose(value)
            }}
          />
          <Show when={typing() && props.gitbutler}>
            <PathPicker
              class="w-72 max-w-full"
              size="sm"
              aria-label="Worktree folder"
              placeholder="/path/to/worktrees"
              value={typedFolder() ?? ''}
              disabled={changingFolder()}
              onValueChange={setTypedFolder}
              onCommit={(path) => void useFolder(path)}
              {...(props.browse ? { browse: props.browse } : {})}
            />
          </Show>
          <span
            class="block min-w-0 max-w-full truncate font-mono text-xs text-muted-foreground"
            data-slot="worktree-folder"
            title={`${pattern()}/<name>`}
          >
            {`${pattern()}/<name>`}
          </span>
        </div>
      </SettingsRow>
    </>
  )
}

/** The folder setting over a Dev Runtime: authorization and typeahead go through the runtime. */
export function WorktreeFolderPanel(
  props: Omit<WorktreeFolderSettingProps, 'gitbutler' | 'browse'> & { runtime?: DevRuntimeService }
) {
  const gitbutler = createMemo(() =>
    props.runtime ? createGitButlerClient(props.runtime) : undefined
  )
  const browse = createMemo(() => runtimePathBrowse(props.runtime))
  return (
    <WorktreeFolderSetting
      gitbutler={gitbutler()}
      location={props.location}
      worktreeFolder={props.worktreeFolder}
      onWorktreeLocationChange={props.onWorktreeLocationChange}
      {...(props.pickFolder ? { pickFolder: props.pickFolder } : {})}
      {...(browse() ? { browse: browse() } : {})}
    />
  )
}
