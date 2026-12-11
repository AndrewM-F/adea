import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Alert, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { Download, Package } from '@lucide/solid'
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'

import {
  appPackageFailureCopy,
  appPermissionCopy,
  formatAppSize,
  type AppPackage,
  type AppPackagePreview,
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

/** What the consent step is about: a catalog app, or a staged link or folder package. */
type Consent = Readonly<{ app: AppPackage; token?: string }>

/**
 * The App Library's installable apps: what the owner's app sources offer, with Install (after
 * reading what the app asks for), Update and Uninstall, and an entry to install from a link or a
 * local folder. There is no review: an app from a source that doesn't sign is labelled Unverified
 * and its consent step says it runs with full access. The catalogs are read when this section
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
  const [consent, setConsent] = createSignal<Consent>()
  const [linkOpen, setLinkOpen] = createSignal(false)
  const [link, setLink] = createSignal('')
  const [removing, setRemoving] = createSignal<AppPackage>()
  /** The app the last Install, Update or Uninstall was for: its messages show below its grid. */
  const [lastActed, setLastActed] = createSignal<AppPackage>()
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
  const install = (target: Consent) =>
    run(
      target.app.id,
      () => {
        setConsent(undefined)
        const { app, token } = target
        return token === undefined
          ? props.service.install(app.source, app.id, app.permissions)
          : props.service.installStaged(token, app.permissions)
      },
      async () => {
        await loadInto(target.app.id)
        setNotice(`${target.app.name} was installed.`)
      }
    )
  const cancelConsent = () => {
    const token = consent()?.token
    setConsent(undefined)
    if (token !== undefined) void props.service.discardStaged(token).catch(() => undefined)
  }
  /** Reads a link or a picked folder; a package opens the consent step, a catalog is listed. */
  async function stage(action: () => Promise<AppPackagePreview | 'source' | undefined>) {
    if (busy()) return
    cancelConsent()
    setBusy('link')
    setFailure(undefined)
    setNotice(undefined)
    try {
      const result = await action()
      if (result === 'source') {
        setLink('')
        setLinkOpen(false)
        setNotice('The catalog was added.')
      } else if (result) {
        setLink('')
        setLinkOpen(false)
        setConsent({ app: result.app, token: result.token })
      }
    } catch (error) {
      setFailure(appPackageFailureCopy(failureCode(error)))
    } finally {
      setBusy(undefined)
    }
  }
  const addLink = () =>
    stage(async () => {
      const result = await props.service.addLink(link().trim())
      if (result.kind === 'package') return result.preview
      setState(result.state)
      return 'source'
    })
  const pickFolder = () => stage(() => props.service.stageFolder?.() ?? Promise.resolve(undefined))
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
  const discoverySections = [
    {
      kind: 'community',
      title: 'Community',
      description:
        "Apps ported from open-source plugins, under their authors' licenses. Nobody reviews them, and each one runs with full access.",
    },
    {
      kind: 'third-party',
      title: 'Third-party',
      description: "Apps published in their authors' repositories.",
    },
  ] as const
  const appSourceKind = (app: AppPackage) =>
    state()?.sources.find((source) => source.id === app.source)?.kind
  const official = () =>
    apps().filter(
      (app) => !discoverySections.some((section) => section.kind === appSourceKind(app))
    )
  const unavailableSources = () =>
    (state()?.sources ?? []).filter((source) => source.status !== 'ready')
  const stepSection = () => {
    const target = consent()
    if (target) return target.token === undefined ? appSourceKind(target.app) : undefined
    const app = removing() ?? lastActed()
    return app && appSourceKind(app)
  }

  const tile = (app: AppPackage, inCommunity: boolean) => (
    <div
      class="workspace-app-library__tile"
      data-app-package={app.id}
      data-enabled={app.installed ? 'true' : 'false'}
    >
      <div class="workspace-app-library__tile-media">
        <Show
          when={app.icon}
          fallback={
            <span class="workspace-app-library__tile-icon" aria-hidden="true">
              <Package />
            </span>
          }
        >
          {(icon) => (
            // A catalog icon keeps its colours whether or not the app is installed. A glyph (SVG)
            // is drawn in the text colour through a mask, since an <img> can't inherit it.
            <span
              class="flex size-18 items-center justify-center overflow-hidden rounded-xl border bg-card p-3 shadow-2xs"
              aria-hidden="true"
              data-app-icon={app.iconKind ?? 'image'}
            >
              <Show
                when={app.iconKind === 'glyph'}
                fallback={
                  <img
                    src={icon()}
                    alt=""
                    class="size-full object-contain"
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                  />
                }
              >
                <span
                  class="size-8 bg-foreground mask-(--app-icon) mask-contain mask-center mask-no-repeat"
                  ref={(element) =>
                    element.style.setProperty('--app-icon', `url("${encodeURI(icon())}")`)
                  }
                />
              </Show>
            </span>
          )}
        </Show>
        <Show when={!app.installed && app.available}>
          <ActionButton
            variant="outline"
            size="icon-xs"
            class="absolute -top-1.5 -end-1.5"
            aria-label={`Install ${app.name}`}
            tooltip={app.description}
            disabled={busy() !== undefined}
            onClick={() => {
              setLastActed(app)
              setConsent({ app })
            }}
          >
            <Download aria-hidden="true" />
          </ActionButton>
        </Show>
      </div>
      <span class="workspace-app-library__tile-name">{app.name}</span>
      <span class="workspace-app-library__tile-caption">{caption(app)}</span>
      {/* The Community heading says once that its apps are unreviewed, not on every tile. */}
      <Show when={!app.verified && !inCommunity}>
        <span class="workspace-app-library__tile-caption" data-unverified="">
          Unverified
        </span>
      </Show>
      <Show when={app.installed}>
        <div class="flex items-center justify-center gap-1">
          <Show when={app.updateAvailable}>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy() !== undefined}
              onClick={() => {
                setLastActed(app)
                void update(app)
              }}
            >
              Update
            </Button>
          </Show>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy() !== undefined}
            onClick={() => {
              setLastActed(app)
              setRemoving(app)
            }}
          >
            Uninstall
          </Button>
        </div>
      </Show>
    </div>
  )

  /** Messages, and the consent or uninstall step, shown below the grid they belong to. */
  const steps = () => (
    <>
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
        {({ app, token }) => (
          <div class="flex max-w-4xl flex-col gap-2" data-step="consent">
            <Text variant="label">
              {app.name} {app.available?.version} by {app.publisher}
              {app.available ? `, ${formatAppSize(app.available.bytes)}` : ''}
            </Text>
            <Text variant="caption">{app.description}</Text>
            <Show when={app.origin}>
              {(origin) => <Text variant="caption">From {origin()}</Text>}
            </Show>
            <Show when={!app.verified}>
              <Alert variant="warning" role="alert" data-unverified-warning="">
                <AlertTitle>Unverified app</AlertTitle>
                <AlertDescription>
                  It runs with full access to Adea and this computer. Adea has not checked it.
                  Install it only if you trust where it came from.
                </AlertDescription>
              </Alert>
            </Show>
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
              <Button
                size="sm"
                disabled={busy() !== undefined}
                onClick={() => void install({ app, token })}
              >
                Install
              </Button>
              <Button size="sm" variant="ghost" onClick={cancelConsent}>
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
    </>
  )

  return (
    <div class="flex flex-col gap-8" data-app-packages="">
      <section class="flex flex-col gap-3" aria-labelledby="workspace-app-library-get-more">
        <Heading as="h2" size="section" id="workspace-app-library-get-more">
          Get more apps
        </Heading>
        <Show when={unreadable()}>
          <Text variant="caption" role="alert">
            Couldn't read your app sources.
          </Text>
        </Show>
        <Show when={state() && apps().length === 0 && !unreadable()}>
          <Text variant="caption">
            No apps to install{query() ? ' match this search' : ' yet'}.
          </Text>
        </Show>
        <Show when={official().length > 0}>
          <div class="workspace-app-library__grid">
            <For each={official()}>{(app) => tile(app, false)}</For>
          </div>
        </Show>
        <Show when={!discoverySections.some((section) => section.kind === stepSection())}>
          {steps()}
        </Show>
        <Show when={!linkOpen()}>
          <div>
            <Button size="sm" variant="ghost" onClick={() => setLinkOpen(true)}>
              Install from link or folder
            </Button>
          </div>
        </Show>
        <Show when={linkOpen()}>
          <form
            class="flex max-w-4xl flex-wrap items-center gap-2"
            data-step="link"
            onSubmit={(event) => {
              event.preventDefault()
              void addLink()
            }}
          >
            <Input
              aria-label="App or catalog link"
              class="min-w-0 flex-1"
              type="url"
              autocomplete="off"
              spellcheck={false}
              placeholder="https://"
              value={link()}
              disabled={busy() !== undefined}
              onInput={(event) => setLink(event.currentTarget.value)}
            />
            <Button type="submit" size="sm" disabled={busy() !== undefined || !link().trim()}>
              Add
            </Button>
            <Show when={props.service.stageFolder}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy() !== undefined}
                onClick={() => void pickFolder()}
              >
                Choose folder
              </Button>
            </Show>
            <Button type="button" size="sm" variant="ghost" onClick={() => setLinkOpen(false)}>
              Cancel
            </Button>
          </form>
        </Show>

        <For each={state()?.revoked ?? []}>
          {(entry) => (
            <Text variant="caption" role="status">
              {entry.removedByAdea
                ? `Adea removed ${entry.id}. ${entry.reason.replace(/\.$/, '')}. Its data was kept.`
                : `${entry.id} was removed by its publisher: ${entry.reason}. Its data was kept.`}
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
      <For each={discoverySections}>
        {(section) => {
          const listings = () => apps().filter((app) => appSourceKind(app) === section.kind)
          const headingId = `workspace-app-library-${section.kind}`
          return (
            <Show
              when={
                state()?.sources.some(
                  (source) => source.kind === section.kind && source.status === 'ready'
                ) ||
                (section.kind === 'third-party' && listings().length > 0)
              }
            >
              <section
                class="flex flex-col gap-3"
                aria-labelledby={headingId}
                data-app-packages-community={section.kind === 'community' ? '' : undefined}
              >
                <div class="flex flex-col gap-1">
                  <Heading as="h2" size="section" id={headingId}>
                    {section.title}
                  </Heading>
                  <Text variant="caption">{section.description}</Text>
                </div>
                <Show
                  when={listings().length > 0}
                  fallback={
                    <Text variant="caption">
                      No {section.kind} apps{query() ? ' match this search' : ' yet'}.
                    </Text>
                  }
                >
                  <div class="workspace-app-library__grid">
                    <For each={listings()}>{(app) => tile(app, section.kind === 'community')}</For>
                  </div>
                </Show>
                <Show when={stepSection() === section.kind}>{steps()}</Show>
              </section>
            </Show>
          )
        }}
      </For>
    </div>
  )
}
