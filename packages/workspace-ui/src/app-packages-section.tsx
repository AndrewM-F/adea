import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { Download, Package } from '@lucide/solid'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import {
  appPackageFailureCopy,
  appPermissionCopy,
  formatAppSize,
  type AppPackage,
  type AppPackagesLibraryService,
  type AppPackagesState,
} from './app-packages'

const SOURCE_COPY: Readonly<Record<string, string>> = {
  not_set_up: 'not set up yet',
  needs_token: 'needs a token',
  not_checked: 'not checked',
  unreachable: "couldn't be reached",
  forbidden: 'refused access',
  invalid: "sent an app list that didn't verify",
}

/** While an install or update runs, the download progress is read this often. */
const PROGRESS_POLL_MS = 400

const failureCode = (error: unknown) => (error instanceof Error ? error.message : '')

function caption(app: AppPackage): string {
  if (app.progress) {
    const percent = app.progress.total > 0 ? (app.progress.bytes / app.progress.total) * 100 : 0
    return `Downloading ${Math.round(percent)}%`
  }
  if (app.installed)
    return app.updateAvailable ? 'Update available' : `Installed ${app.installed.version}`
  return app.available ? formatAppSize(app.available.bytes) : 'Not available'
}

/**
 * The App Library's installable apps: what the owner's app sources offer, with Install (after
 * reading what the app asks for), Update and Uninstall. The catalogs are read when this section
 * first renders, never at startup.
 */
export function AppPackagesSection(props: {
  service: AppPackagesLibraryService
  search: string
  /** An app was installed or updated and is loaded in this window. */
  onInstalled?(id: string): void
  onUninstalled?(id: string): void
}) {
  const [state, setState] = createSignal<AppPackagesState>()
  const [unreadable, setUnreadable] = createSignal(false)
  const [busy, setBusy] = createSignal<string>()
  const [consent, setConsent] = createSignal<AppPackage>()
  const [removing, setRemoving] = createSignal<AppPackage>()
  const [failure, setFailure] = createSignal<string>()
  const [notice, setNotice] = createSignal<string>()
  let poll: ReturnType<typeof setInterval> | undefined
  const stopPolling = () => {
    if (poll !== undefined) clearInterval(poll)
    poll = undefined
  }
  onCleanup(stopPolling)

  onSettled(() => {
    void props.service.refresh().then(
      (next) => setState(next),
      () => setUnreadable(true)
    )
  })

  async function run(
    id: string,
    action: () => Promise<AppPackagesState>,
    after?: () => Promise<void>
  ) {
    if (busy()) return
    setBusy(id)
    setFailure(undefined)
    setNotice(undefined)
    poll = setInterval(() => {
      void props.service.state().then(setState, () => undefined)
    }, PROGRESS_POLL_MS)
    try {
      setState(await action())
      await after?.()
    } catch (error) {
      setFailure(appPackageFailureCopy(failureCode(error)))
    } finally {
      stopPolling()
      setBusy(undefined)
    }
  }

  const loadInto = async (id: string) => {
    const loaded = await props.service.load()
    if (loaded.includes(id)) props.onInstalled?.(id)
  }
  const install = (app: AppPackage) =>
    run(
      app.id,
      () => {
        setConsent(undefined)
        return props.service.install(app.source, app.id, app.permissions)
      },
      async () => {
        await loadInto(app.id)
        setNotice(`${app.name} was installed.`)
      }
    )
  const update = (app: AppPackage) =>
    run(
      app.id,
      () => props.service.update(app.id),
      async () => {
        await loadInto(app.id)
        setNotice(`${app.name} was updated. Restart ADEA to use the new version.`)
      }
    )
  const uninstall = (app: AppPackage, keepData: boolean) =>
    run(
      app.id,
      () => {
        setRemoving(undefined)
        return props.service.uninstall(app.id, keepData)
      },
      async () => {
        props.service.unload(app.id)
        props.onUninstalled?.(app.id)
        setNotice(
          keepData ? `${app.name} was removed. Its data was kept.` : `${app.name} was removed.`
        )
      }
    )

  const query = () => props.search.trim().toLowerCase()
  const apps = () =>
    (state()?.apps ?? []).filter((app) =>
      `${app.name} ${app.publisher} ${app.description}`.toLowerCase().includes(query())
    )
  const unavailableSources = () =>
    (state()?.sources ?? []).filter((source) => source.status !== 'ready')

  return (
    <section
      class="flex flex-col gap-3"
      aria-labelledby="workspace-app-library-get-more"
      data-app-packages=""
    >
      <Heading as="h2" size="section" id="workspace-app-library-get-more">
        Get more apps
      </Heading>
      <Show when={unreadable()}>
        <Text variant="caption" role="alert">
          Couldn't read your app sources.
        </Text>
      </Show>
      <Show when={state() && apps().length === 0 && !unreadable()}>
        <Text variant="caption">No apps to install{query() ? ' match this search' : ' yet'}.</Text>
      </Show>
      <Show when={apps().length > 0}>
        <div class="workspace-app-library__grid">
          <For each={apps()}>
            {(app) => (
              <div
                class="workspace-app-library__tile"
                data-app-package={app.id}
                data-enabled={app.installed ? 'true' : 'false'}
              >
                <div class="workspace-app-library__tile-media">
                  <span class="workspace-app-library__tile-icon" aria-hidden="true">
                    <Package />
                  </span>
                  <Show when={!app.installed && app.available}>
                    <ActionButton
                      variant="outline"
                      size="icon-xs"
                      class="absolute -top-1.5 -end-1.5"
                      aria-label={`Install ${app.name}`}
                      tooltip={app.description}
                      disabled={busy() !== undefined}
                      onClick={() => setConsent(app)}
                    >
                      <Download aria-hidden="true" />
                    </ActionButton>
                  </Show>
                </div>
                <span class="workspace-app-library__tile-name">{app.name}</span>
                <span class="workspace-app-library__tile-caption">{caption(app)}</span>
                <Show when={app.installed}>
                  <div class="flex items-center justify-center gap-1">
                    <Show when={app.updateAvailable}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy() !== undefined}
                        onClick={() => void update(app)}
                      >
                        Update
                      </Button>
                    </Show>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy() !== undefined}
                      onClick={() => setRemoving(app)}
                    >
                      Uninstall
                    </Button>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </div>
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

      <Show when={consent()} keyed>
        {(app) => (
          <div class="flex max-w-4xl flex-col gap-2" data-step="consent">
            <Text variant="label">
              {app.name} {app.available?.version} by {app.publisher}
              {app.available ? `, ${formatAppSize(app.available.bytes)}` : ''}
            </Text>
            <Text variant="caption">{app.description}</Text>
            <Show
              when={app.permissions.length > 0}
              fallback={<Text variant="caption">It asks for no permissions.</Text>}
            >
              <Text variant="caption">It will be able to:</Text>
              <ul class="list-disc ps-5" aria-label={`${app.name} permissions`}>
                <For each={app.permissions}>
                  {(permission) => (
                    <li>
                      <Text variant="caption">{appPermissionCopy(permission)}</Text>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <div class="flex gap-2">
              <Button size="sm" disabled={busy() !== undefined} onClick={() => void install(app)}>
                Install
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConsent(undefined)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </Show>

      <Show when={removing()} keyed>
        {(app) => (
          <div class="flex max-w-4xl flex-col gap-2" data-step="uninstall">
            <Text variant="label">Uninstall {app.name}?</Text>
            <div class="flex gap-2">
              <Button
                size="sm"
                disabled={busy() !== undefined}
                onClick={() => void uninstall(app, true)}
              >
                Uninstall, keep data
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy() !== undefined}
                onClick={() => void uninstall(app, false)}
              >
                Uninstall and delete data
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRemoving(undefined)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </Show>

      <For each={state()?.revoked ?? []}>
        {(entry) => (
          <Text variant="caption" role="status">
            {entry.id} was removed by its publisher: {entry.reason}. Its data was kept.
          </Text>
        )}
      </For>
      <For each={unavailableSources()}>
        {(source) => (
          <Text variant="caption">
            {source.name} {SOURCE_COPY[source.status] ?? source.status}.
          </Text>
        )}
      </For>
    </section>
  )
}
