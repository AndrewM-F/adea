import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Brain, Download } from 'lucide-solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, For, Match, onMount, Show, Switch } from 'solid-js'

import {
  addOnPermissionCopy,
  CORTANA_PROJECT_ID,
  type CortanaAddOnLibraryService,
  type CortanaAddOnMapping,
  type CortanaAddOnLibraryState,
  type CortanaAddOnRelease,
} from './cortana-add-on'

const KEY_NOT_PUBLISHED = "Not available yet: the release key isn't published."

/** Plain copy for a refusal from the desktop host; the code names the step that failed. */
function cortanaAddOnFailureCopy(code: string): string {
  switch (code) {
    case 'untrusted_key':
      return KEY_NOT_PUBLISHED
    case 'platform_unsupported':
      return "Cortana isn't available for this computer."
    case 'release_unavailable':
    case 'asset_missing':
      return 'No Cortana release is available for this computer yet.'
    case 'incompatible':
      return "This Cortana release doesn't work with this version of Adea."
    case 'asset_mismatch':
    case 'artifact_mismatch':
    case 'artifact_unreadable':
    case 'signature_invalid':
    case 'manifest_invalid':
    case 'transport_not_local':
      return "The download didn't match the signed release. Nothing was installed."
    case 'export_failed':
      return "Cortana's memory couldn't be exported. Nothing was removed."
    case 'lane_invalid':
      return "That project name can't be used. Use letters, numbers, dots, dashes or underscores."
    case 'integrity_failure':
    case 'corrupt':
      return "Cortana's files on this computer don't match the signed release. Uninstall and install it again."
    case 'start_failed':
      return "Cortana didn't start. Nothing changed. Try again."
    case 'update_not_newer':
      return 'This Cortana is already as new as the release on your update channel.'
    case 'update_rolled_back':
      return "The new Cortana didn't start, so the previous version was put back. Its memory and projects are unchanged."
    case 'update_failed':
      return "Cortana couldn't be updated. The installed version and its memory are unchanged."
    case 'update_in_progress':
      return 'Cortana is already updating. Try again in a moment.'
    default:
      return 'That did not work. Nothing changed. Try again.'
  }
}

const failureCode = (error: unknown) => (error instanceof Error ? error.message : '')

const STATUS: Record<CortanaAddOnLibraryState['availability'], string> = {
  not_installed: 'Not installed',
  installed: 'Installed',
  active: 'Active',
  disabled: 'Turned off',
  corrupt: 'Damaged',
}

/**
 * Cortana's App Library entry. Cortana is an add-on with no view of its own: the owner installs
 * it after reading what it asks to do, maps this workspace to a Cortana project to activate it,
 * updates it in place (memory and mappings stay), and can save its memory to a folder before
 * uninstalling.
 */
export function CortanaAddOnCard(props: { service: CortanaAddOnLibraryService }) {
  const [state, setState] = createSignal<CortanaAddOnLibraryState>()
  const [unreadable, setUnreadable] = createSignal(false)
  /** The release whose permissions the owner is reading before install. */
  const [consent, setConsent] = createSignal<CortanaAddOnRelease>()
  /** A newer release whose permissions the owner is reading before updating in place. */
  const [upgrade, setUpgrade] = createSignal<CortanaAddOnRelease>()
  /** Uninstall in progress, with the export folder the owner picked, if any. */
  const [removal, setRemoval] = createSignal<Readonly<{ folder: string | null }>>()
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal<string>()
  const [notice, setNotice] = createSignal<string>()

  /** This workspace's mapping, and the project the owner is typing for it. */
  const [mapping, setMapping] = createSignal<CortanaAddOnMapping>()
  const [project, setProject] = createSignal('')
  const [projectEdited, setProjectEdited] = createSignal(false)

  async function refresh() {
    try {
      const next = await props.service.state()
      setState(next)
      setUnreadable(false)
      if (next.availability === 'not_installed') {
        setMapping(undefined)
        setProjectEdited(false)
        setProject('')
      } else {
        const mapped = await props.service.mapping()
        setMapping(mapped)
        if (!projectEdited()) setProject(mapped.projectId ?? mapped.suggestedProjectId)
      }
    } catch {
      setUnreadable(true)
    }
  }
  onMount(() => void refresh())

  async function run(action: () => Promise<void>) {
    if (busy()) return
    setBusy(true)
    setFailure(undefined)
    setNotice(undefined)
    try {
      await action()
    } catch (error) {
      setFailure(cortanaAddOnFailureCopy(failureCode(error)))
    } finally {
      setBusy(false)
      await refresh()
    }
  }

  const projectValid = () => CORTANA_PROJECT_ID.test(project())
  const availability = () => state()?.availability
  const installed = () => availability() !== undefined && availability() !== 'not_installed'

  const review = () =>
    run(async () => {
      setConsent(await props.service.review())
    })
  const install = (release: CortanaAddOnRelease) =>
    run(async () => {
      setConsent(undefined)
      await props.service.install(release, release.requestedPermissions)
    })
  const checkForUpdate = () =>
    run(async () => {
      const release = await props.service.review()
      if (release.version === state()?.version)
        setNotice(`Cortana ${release.version} is the newest version.`)
      else setUpgrade(release)
    })
  const update = (release: CortanaAddOnRelease) =>
    run(async () => {
      setUpgrade(undefined)
      await props.service.update(release, release.requestedPermissions)
      setNotice(`Cortana was updated to ${release.version}. Its memory and projects were kept.`)
    })
  const updateButton = () => (
    <Button size="sm" variant="ghost" disabled={busy()} onClick={() => void checkForUpdate()}>
      Check for update
    </Button>
  )
  const pickFolder = (current: string | null) =>
    run(async () => {
      const folder = await props.service.pickExportFolder()
      setRemoval({ folder: folder ?? current })
    })
  const uninstall = (folder: string | null) =>
    run(async () => {
      const removed = await props.service.uninstall(folder)
      setRemoval(undefined)
      setNotice(
        removed.exportedTo
          ? `Cortana was removed. Its memory is saved in ${removed.exportedTo}.`
          : 'Cortana was removed.'
      )
    })

  const activate = () =>
    run(async () => {
      await props.service.activate(project())
      setProjectEdited(false)
    })

  const installLabel = () =>
    state()?.releaseKeyPublished ? 'Install Cortana' : 'Install Cortana (not available yet)'

  return (
    <section
      aria-labelledby="cortana-add-on-title"
      class="flex max-w-4xl flex-col gap-3"
      data-add-on="cortana"
    >
      {/* Cortana is drawn exactly like the apps above it: the mark, the name under it and a
          status caption. The install button takes the place of the apps' add button. */}
      <div class="workspace-app-library__grid">
        <div
          class="workspace-app-library__tile"
          data-tile="cortana"
          data-enabled={installed() ? 'true' : 'false'}
        >
          <div class="workspace-app-library__tile-media">
            <span class="workspace-app-library__tile-icon" aria-hidden="true">
              <Brain />
            </span>
            <Show when={availability() === 'not_installed'}>
              <ActionButton
                variant="outline"
                size="icon-xs"
                class="absolute -top-1.5 -end-1.5"
                aria-label={installLabel()}
                tooltip="Context and memory for agents, from sources on this computer. Optional: agents work without it."
                disabled={busy() || !state()?.releaseKeyPublished}
                onClick={() => void review()}
              >
                <Download aria-hidden="true" />
              </ActionButton>
            </Show>
          </div>
          <span class="workspace-app-library__tile-name" id="cortana-add-on-title">
            Cortana
          </span>
          <span class="workspace-app-library__tile-caption">
            {availability() ? STATUS[availability()!] : 'Checking'}
          </span>
        </div>
      </div>

      <Show when={unreadable()}>
        <Text variant="caption" role="alert">
          Couldn't check Cortana on this computer.
        </Text>
      </Show>
      <Show when={failure()}>
        {(message) => (
          <Text variant="caption" role="alert">
            {message()}
          </Text>
        )}
      </Show>
      <Show when={notice()}>
        {(message) => (
          <Text variant="caption" role="status">
            {message()}
          </Text>
        )}
      </Show>

      <Switch>
        <Match when={consent()} keyed>
          {(release) => (
            <div class="flex flex-col gap-2" data-step="consent">
              <Text variant="label">Cortana {release.version} will be able to:</Text>
              <ul class="list-disc ps-5" aria-label="Cortana permissions">
                <For each={release.requestedPermissions}>
                  {(permission) => (
                    <li>
                      <Text variant="caption">{addOnPermissionCopy[permission] ?? permission}</Text>
                    </li>
                  )}
                </For>
              </ul>
              <div class="flex gap-2">
                <Button size="sm" disabled={busy()} onClick={() => void install(release)}>
                  Allow and install
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => setConsent(undefined)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Match>
        <Match when={upgrade()} keyed>
          {(release) => (
            <div class="flex flex-col gap-2" data-step="update">
              <Text variant="label">
                Update Cortana
                <Show when={state()?.version}>{(current) => <> from {current()}</>}</Show> to{' '}
                {release.version}
              </Text>
              <Text variant="caption">
                Cortana's memory, sources and projects stay. If the new version doesn't start, the
                current one is put back.
              </Text>
              <Text variant="caption">Cortana {release.version} will be able to:</Text>
              <ul class="list-disc ps-5" aria-label="Cortana permissions">
                <For each={release.requestedPermissions}>
                  {(permission) => (
                    <li>
                      <Text variant="caption">{addOnPermissionCopy[permission] ?? permission}</Text>
                    </li>
                  )}
                </For>
              </ul>
              <div class="flex gap-2">
                <Button size="sm" disabled={busy()} onClick={() => void update(release)}>
                  Allow and update
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => setUpgrade(undefined)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Match>
        <Match when={removal()} keyed>
          {({ folder }) => (
            <div class="flex flex-col gap-2" data-step="uninstall">
              <Show
                when={availability() !== 'corrupt'}
                fallback={
                  <Text variant="caption">
                    Cortana's files are damaged, so its memory can't be exported.
                  </Text>
                }
              >
                <Text variant="caption">
                  Uninstalling deletes Cortana and its memory. Export the memory to a folder first.
                </Text>
                <div class="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={folder ? 'outline' : 'default'}
                    disabled={busy()}
                    onClick={() => void pickFolder(folder)}
                  >
                    {folder ? 'Change folder' : 'Choose export folder'}
                  </Button>
                  <Show when={folder}>{(path) => <Text variant="code">{path()}</Text>}</Show>
                </div>
              </Show>
              <div class="flex flex-wrap gap-2">
                <Show when={availability() !== 'corrupt'}>
                  <Button
                    size="sm"
                    disabled={busy() || !folder}
                    onClick={() => void uninstall(folder)}
                  >
                    Export and uninstall
                  </Button>
                </Show>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy()}
                  onClick={() => void uninstall(null)}
                >
                  {availability() === 'corrupt' ? 'Uninstall' : 'Uninstall without export'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => setRemoval(undefined)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Match>
        <Match when={availability() === 'not_installed' && !state()?.releaseKeyPublished}>
          <Text variant="caption">{KEY_NOT_PUBLISHED}</Text>
        </Match>
        <Match when={installed()}>
          <div class="flex flex-col gap-2">
            <Show
              when={availability() === 'active'}
              fallback={
                <Show when={availability() !== 'corrupt'}>
                  <form
                    class="flex flex-col gap-2"
                    data-step="mapping"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (projectValid()) void activate()
                    }}
                  >
                    <Label for="cortana-add-on-project">Cortana project for this workspace</Label>
                    <Input
                      id="cortana-add-on-project"
                      name="project"
                      class="max-w-sm"
                      required
                      maxLength={200}
                      autocomplete="off"
                      spellcheck={false}
                      disabled={busy()}
                      aria-invalid={!projectValid() || undefined}
                      aria-describedby="cortana-add-on-project-help"
                      value={project()}
                      onInput={(event) => {
                        setProjectEdited(true)
                        setProject(event.currentTarget.value.trim())
                      }}
                    />
                    <Text variant="caption" id="cortana-add-on-project-help">
                      Agents in this workspace read context from this project and save only the
                      memories you approve to it. Nothing leaves this computer.
                    </Text>
                    <div class="flex flex-wrap gap-2">
                      <Button size="sm" type="submit" disabled={busy() || !projectValid()}>
                        Activate
                      </Button>
                      {updateButton()}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy()}
                        onClick={() => setRemoval({ folder: null })}
                      >
                        Uninstall
                      </Button>
                    </div>
                  </form>
                </Show>
              }
            >
              <Show when={mapping()?.projectId}>
                {(mapped) => (
                  <Text variant="caption" data-mapped-project={mapped()}>
                    This workspace uses the Cortana project <Text variant="code">{mapped()}</Text>.
                  </Text>
                )}
              </Show>
              <div class="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  onClick={() => void run(() => props.service.deactivate())}
                >
                  Deactivate
                </Button>
                {updateButton()}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => setRemoval({ folder: null })}
                >
                  Uninstall
                </Button>
              </div>
            </Show>
            <Show when={availability() === 'corrupt'}>
              <div class="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => setRemoval({ folder: null })}
                >
                  Uninstall
                </Button>
              </div>
            </Show>
          </div>
        </Match>
      </Switch>
    </section>
  )
}
