import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  createNoticeToast,
  dismissNotice,
  notifyInfo,
  notifyWarning,
} from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'
import {
  Download,
  Info,
  Link,
  Package,
  Share2,
  ShieldCheck,
  ShieldOff,
  Trash2,
} from '@lucide/solid'
import { type JSX } from '@solidjs/web'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  type Accessor,
} from 'solid-js'

import { keyedRows } from './keyed-rows'

import {
  APP_PACKAGE_FULL_ACCESS_COPY,
  APP_PACKAGE_SANDBOX_COPY,
  appPackageBadge,
  appPackageNewPermissions,
  appPackageSandboxCopy,
  appPackageFailureCopy,
  appPackageShareable,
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

/** The busy id while a Full access switch is applied. */
const FULL_ACCESS = 'full-access'

const failureCode = (error: unknown) => (error instanceof Error ? error.message : '')

/**
 * Installing or uninstalling takes the pressed button off the page (its dialog closes, then the
 * app moves between these lists and the grid), so focus left with nowhere to be goes to the app's
 * tile, or to the search field when it has none.
 */
const followApp = (id: string) =>
  requestAnimationFrame(() => {
    if (document.activeElement && document.activeElement !== document.body) return
    const key = CSS.escape(id)
    const target =
      document.querySelector<HTMLElement>(`[data-app-id="${key}"] [data-tile-open]`) ??
      document.querySelector<HTMLElement>(`[data-app-package="${key}"] button`) ??
      document.querySelector<HTMLElement>('.workspace-app-library input[type="search"]')
    target?.focus()
  })

/**
 * Every field counts, since the dialogs a tile opens are about its row's app: one left out would
 * show what was true before (a publisher trusted since, a permission granted).
 */
function sameAppPackage(left: AppPackage, right: AppPackage): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function AppPackageTile(props: {
  app: Accessor<AppPackage>
  inDiscovery: boolean
  busy: Accessor<string | undefined>
  onInstall(app: AppPackage): void
  onUpdate(app: AppPackage): void
  onRemove(app: AppPackage): void
}): JSX.Element {
  return (
    <div
      class="workspace-app-library__tile"
      data-app-package={props.app().id}
      data-enabled={props.app().installed ? 'true' : 'false'}
    >
      <div class="workspace-app-library__tile-media">
        <AppPackageIcon app={props.app()} size="tile" />
        <Show when={!props.app().installed && props.app().available}>
          <ActionButton
            variant="outline"
            size="icon-xs"
            class="absolute -top-1.5 -end-1.5"
            aria-label={`Install ${props.app().name}`}
            tooltip={props.app().description}
            disabled={props.busy() !== undefined}
            onClick={() => props.onInstall(props.app())}
          >
            <Download aria-hidden="true" />
          </ActionButton>
        </Show>
      </div>
      <span class="workspace-app-library__tile-name" title={props.app().name}>
        {props.app().name}
      </span>
      <span class="workspace-app-library__tile-caption">{caption(props.app())}</span>
      {/* A discovery heading says once that its apps are unreviewed, not on every tile. */}
      <Show when={!props.app().verified && !props.inDiscovery}>
        <span class="workspace-app-library__tile-caption" data-unverified="">
          Unverified
        </span>
      </Show>
      <Show when={props.app().installed}>
        <div class="flex items-center justify-center gap-1">
          <Show when={props.app().updateAvailable}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Update ${props.app().name}`}
              disabled={props.busy() !== undefined}
              onClick={() => props.onUpdate(props.app())}
            >
              Update
            </Button>
          </Show>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Uninstall ${props.app().name}`}
            disabled={props.busy() !== undefined}
            onClick={() => props.onRemove(props.app())}
          >
            Uninstall
          </Button>
        </div>
      </Show>
    </div>
  )
}

/**
 * Keyed grid of installable app tiles. Each poll or install completion returns fresh
 * `AppPackage` objects from the shell; keying by `(source, id)` with field-level equality keeps
 * untouched tiles and their icons mounted instead of tearing down and reloading the whole grid.
 */
function AppPackageGrid(props: {
  apps: Accessor<readonly AppPackage[]>
  inDiscovery: boolean
  busy: Accessor<string | undefined>
  onInstall(app: AppPackage): void
  onUpdate(app: AppPackage): void
  onRemove(app: AppPackage): void
}): JSX.Element {
  const rows = keyedRows(props.apps, (app) => `${app.source}:${app.id}`, sameAppPackage)
  return (
    <div class="workspace-app-library__grid">
      <For each={rows()}>
        {(row) => (
          <AppPackageTile
            app={row.item}
            inDiscovery={props.inDiscovery}
            busy={props.busy}
            onInstall={props.onInstall}
            onUpdate={props.onUpdate}
            onRemove={props.onRemove}
          />
        )}
      </For>
    </div>
  )
}

function caption(app: AppPackage): string {
  if (app.progress) {
    const percent = app.progress.total > 0 ? (app.progress.bytes / app.progress.total) * 100 : 0
    return `Downloading ${Math.round(percent)}%`
  }
  if (app.installed)
    return app.updateAvailable ? 'Update available' : `Installed ${app.installed.version}`
  return app.available ? formatAppSize(app.available.bytes) : 'Not available'
}

/** What the install dialog is about: a catalog app, or a staged link or folder package. */
type Consent = Readonly<{ app: AppPackage; token?: string }>

/** What the App Library grid can ask of this section for an installed app's tile. */
export type AppPackagesControls = Readonly<{
  uninstall(id: string): void
  update(id: string): void
  /** Updates every installed app with an available update (reviewing any that ask for new permissions). */
  updateAll(): void
  /** The active package operation id (`'update-all'`, an app id, etc.), when one is running. */
  busy: Accessor<string | undefined>
  /** Opens the app's access dialog (its permissions and the Full access switch). */
  access?(id: string): void
  /** Shares the app: saves the owner's own app as a package, or copies the link it came from. */
  share?(id: string): void
}>

/**
 * What an installed app's tile in the App Library grid adds: the badge for where it came from
 * (none for an official app), or its dedicated action row (Access, Share, Update, Uninstall)
 * placed above the move/reorder row.
 */
export function InstalledAppTileExtras(props: {
  part: 'badge' | 'actions'
  app: AppPackage
  sources: AppPackagesState['sources']
  controls: AppPackagesControls
}) {
  const badge = () => appPackageBadge(props.app, props.sources)
  return (
    <Switch>
      <Match when={props.part === 'badge'}>
        <Show when={badge()}>
          {(label) => (
            <Badge variant="outline" size="sm" data-app-badge="">
              {label()}
            </Badge>
          )}
        </Show>
      </Match>
      <Match when={props.part === 'actions'}>
        <Show when={props.app.runtime !== undefined && props.controls.access}>
          {(access) => (
            <Show when={props.app.runtime === 'frame' || props.app.fullAccess}>
              <ActionButton
                variant="ghost"
                size="icon-xs"
                aria-label={`Access for ${props.app.name}`}
                tooltip={`Access for ${props.app.name}`}
                data-app-access=""
                onClick={() => access()(props.app.id)}
              >
                <ShieldCheck aria-hidden="true" />
              </ActionButton>
            </Show>
          )}
        </Show>
        <Show when={appPackageShareable(props.app) && props.controls.share}>
          {(share) => (
            <ActionButton
              variant="ghost"
              size="icon-xs"
              aria-label={`Share ${props.app.name}`}
              tooltip={
                appPackageShareable(props.app) === 'export'
                  ? `Save ${props.app.name} as a package to share`
                  : `Copy the link ${props.app.name} came from`
              }
              data-app-share=""
              onClick={() => share()(props.app.id)}
            >
              <Share2 aria-hidden="true" />
            </ActionButton>
          )}
        </Show>
        <ActionButton
          variant="ghost"
          size="icon-xs"
          aria-label={
            props.app.updateAvailable
              ? `Update ${props.app.name}`
              : `${props.app.name} is up to date`
          }
          tooltip={
            props.app.updateAvailable
              ? props.app.available?.version
                ? `Update ${props.app.name} to ${props.app.available.version}`
                : `Update ${props.app.name}`
              : `Already on latest${props.app.installed?.version ? ` (${props.app.installed.version})` : ''}`
          }
          disabled={!props.app.updateAvailable || props.controls.busy() !== undefined}
          onClick={() => props.controls.update(props.app.id)}
        >
          <Download aria-hidden="true" />
        </ActionButton>
        <ActionButton
          variant="ghost"
          size="icon-xs"
          aria-label={`Uninstall ${props.app.name}`}
          tooltip={`Uninstall ${props.app.name}`}
          disabled={props.controls.busy() !== undefined}
          onClick={() => props.controls.uninstall(props.app.id)}
        >
          <Trash2 aria-hidden="true" />
        </ActionButton>
      </Match>
    </Switch>
  )
}

/**
 * An app's mark: the catalog icon when it has one, else the package glyph. A catalog icon keeps
 * its colours whether or not the app is installed. A glyph (SVG) is drawn in the text colour
 * through a mask, since an <img> can't inherit it. `tile` is the Library grid's 72px mark;
 * `summary` is the 40px mark at the head of the install and uninstall dialogs.
 */
function AppPackageIcon(props: { app: AppPackage; size: 'tile' | 'summary' }) {
  const summary = () => props.size === 'summary'
  return (
    <Show
      when={props.app.icon}
      fallback={
        <span
          class={
            summary()
              ? 'flex size-10 shrink-0 items-center justify-center rounded-lg border bg-card shadow-2xs [&_svg]:size-5'
              : 'workspace-app-library__tile-icon'
          }
          aria-hidden="true"
        >
          <Package />
        </span>
      }
    >
      {(icon) => (
        <span
          class={
            summary()
              ? 'flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-card p-1.5 shadow-2xs'
              : 'flex size-18 items-center justify-center overflow-hidden rounded-xl border bg-card p-3 shadow-2xs'
          }
          aria-hidden="true"
          data-app-icon={props.app.iconKind ?? 'image'}
        >
          <Show
            when={props.app.iconKind === 'glyph'}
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
              class={`${summary() ? 'size-5' : 'size-8'} bg-foreground mask-(--app-icon) mask-contain mask-center mask-no-repeat`}
              ref={(element) =>
                element.style.setProperty('--app-icon', `url("${encodeURI(icon())}")`)
              }
            />
          </Show>
        </span>
      )}
    </Show>
  )
}

/**
 * The head of the install and uninstall dialogs: the app's mark, its name with the version, and
 * who publishes it with its size, so the dialog reads as being about this app.
 */
function AppPackageSummary(props: { app: AppPackage; version?: string; bytes?: number }) {
  return (
    <div class="flex min-w-0 items-center gap-3" data-app-summary="">
      <AppPackageIcon app={props.app} size="summary" />
      <div class="flex min-w-0 flex-col">
        <Text variant="label" class="flex min-w-0 max-w-full">
          <span class="truncate" title={props.app.name}>
            {props.app.name}
          </span>
          <Show when={props.version}>
            {(version) => (
              <span
                class="ms-1.5 max-w-1/2 shrink-0 truncate font-normal text-muted-foreground"
                title={version()}
              >
                {version()}
              </span>
            )}
          </Show>
        </Text>
        <Text variant="caption">
          {props.app.publisher}
          {props.bytes !== undefined ? ` · ${formatAppSize(props.bytes)}` : ''}
        </Text>
      </div>
    </div>
  )
}

const DISCOVERY_SECTIONS = [
  {
    kind: 'community',
    title: 'Community',
    about: "Ported from open-source plugins, under their authors' licenses. Nobody reviews them.",
  },
  {
    kind: 'third-party',
    title: 'Third-party',
    about: "Published in their authors' repositories. Nobody reviews them.",
  },
] as const

/**
 * The App Library's installable apps: what the owner's app sources offer and nothing else. An app
 * leaves these lists once it is installed and loaded, since it is then a tile in the Library's own
 * grid, where it is updated and uninstalled (`controls`). Install opens a dialog with everything
 * the app asks for; Install from link takes a catalog or package link, or a local folder. There is
 * no review: an app from a source that doesn't sign is labelled Unverified and its dialog says what
 * full access means. The catalogs are read when this section first renders, never at startup.
 */
export function AppPackagesSection(props: {
  service: AppPackagesLibraryService
  search: string
  /** False while the Library shows only enabled apps: dialogs and messages still work. */
  listed?: boolean
  /** The app is loaded in this window, so it is a tile in the Library's grid. */
  isLoaded?(id: string): boolean
  /** Every new state, for the grid's badges and actions. */
  onState?(state: AppPackagesState): void
  /** Hands the grid the actions for installed apps' tiles. */
  controls?(controls: AppPackagesControls): void
  /** An app was installed, so it is turned on (off for now in safe mode). */
  onInstalled?(id: string): void
  /** An app was updated and is loaded in this window; it stays on or off as it was. */
  onUpdated?(id: string): void
  onUninstalled?(id: string): void
}) {
  const [state, setState] = createSignal<AppPackagesState>()
  const [unreadable, setUnreadable] = createSignal(false)
  /** The sources' catalogs are being read, so what they offer isn't known yet. */
  const [reading, setReading] = createSignal(true)
  const [busy, setBusy] = createSignal<string>()
  const [consent, setConsent] = createSignal<Consent>()
  const [linkOpen, setLinkOpen] = createSignal(false)
  const [link, setLink] = createSignal('')
  const [removing, setRemoving] = createSignal<AppPackage>()
  /** An update whose new version asks for more than the installed one did. */
  const [updating, setUpdating] = createSignal<AppPackage>()
  /** The app whose access dialog is open, by id so it reads the newest state. */
  const [accessId, setAccessId] = createSignal<string>()
  const [failure, setFailure] = createSignal<string>()
  const [notice, setNotice] = createSignal<string>()
  const unavailableSources = () =>
    reading()
      ? []
      : (state()?.sources ?? []).filter(
          (source) => source.id !== 'adea' && source.status !== 'ready'
        )
  createNoticeToast(() => unreadable() && "Couldn't read your app sources.", {
    key: 'app-packages-unreadable',
  })
  createNoticeToast(failure, { key: 'app-packages-failure' })
  createNoticeToast(
    () => state()?.safeMode?.on && 'Safe mode is on: apps you added or downloaded are off.',
    { key: 'app-packages-safe-mode' }
  )
  // Removals and sources that didn't answer are toasts: the library keeps its layout.
  const removals = createMemo(() =>
    (state()?.revoked ?? [])
      .map((entry) =>
        entry.removedByAdea
          ? `ADEA removed ${entry.id}. ${entry.reason.replace(/\.$/, '')}. Its data was kept.`
          : `${entry.id} was removed by its publisher: ${entry.reason.replace(/\.$/, '')}. Its data was kept.`
      )
      .join(' ')
  )
  const sourceProblems = createMemo(() =>
    unavailableSources()
      .map((source) => `${source.name} ${SOURCE_COPY[source.status] ?? source.status}.`)
      .join(' ')
  )
  createEffect(removals, (description) => {
    if (description) notifyWarning('App removed', { description, key: 'app-packages-revoked' })
    else dismissNotice('app-packages-revoked')
  })
  createEffect(sourceProblems, (description) => {
    if (description)
      notifyInfo('App source not ready', { description, key: 'app-packages-sources' })
    else dismissNotice('app-packages-sources')
  })
  createNoticeToast(notice, { key: 'app-packages-notice', tone: 'success' })
  let poll: ReturnType<typeof setInterval> | undefined
  const stopPolling = () => {
    if (poll !== undefined) clearInterval(poll)
    poll = undefined
  }
  onCleanup(stopPolling)

  createEffect(state, (next) => {
    if (next) props.onState?.(next)
  })

  onSettled(() => {
    // What the desktop already knows comes first: installed apps keep their actions (and Install
    // from link and safe mode theirs) while a slow or dead network holds the catalogs up.
    void props.service.state().then(
      (next) => {
        if (reading()) setState(next)
      },
      () => undefined
    )
    void props.service
      .refresh()
      .then(
        (next) => setState(next),
        () => setUnreadable(true)
      )
      .finally(() => setReading(false))
    props.controls?.({
      uninstall: (id) => {
        const app = findApp(id)
        if (app?.installed) setRemoving(app)
      },
      update: (id) => {
        const app = findApp(id)
        if (app?.updateAvailable) askUpdate(app)
      },
      updateAll: () => void updateAll(),
      busy,
      ...(props.service.setFullAccess ? { access: (id: string) => setAccessId(id) } : {}),
      share: (id) => void share(id),
    })
  })

  const findApp = (id: string) => state()?.apps.find((app) => app.id === id)

  /**
   * The owner's own app is saved as a package archive (with its SHA-256 file) where they pick; an
   * app from a link copies that link. Either way the other person uses Install from link.
   */
  async function share(id: string) {
    const app = findApp(id)
    const how = app && appPackageShareable(app)
    if (!app || !how || busy()) return
    setFailure(undefined)
    setNotice(undefined)
    if (how === 'link') {
      await navigator.clipboard.writeText(app.origin!).then(
        () =>
          setNotice(`Copied the link to ${app.name}. Anyone can paste it in Install from link.`),
        () => setFailure("ADEA couldn't copy the link.")
      )
      return
    }
    if (!props.service.exportApp) return
    setBusy(id)
    try {
      const saved = await props.service.exportApp(id)
      if (saved)
        setNotice(
          `Saved ${saved.archive.split(/[\\/]/).at(-1)}. Share its link for Install from link, list it in your team's catalog, or publish it in a GitHub or GitLab release with the adea-app topic.`
        )
    } catch (error) {
      setFailure(appPackageFailureCopy(failureCode(error)))
    } finally {
      setBusy(undefined)
    }
  }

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

  const loadUpdate = async (id: string) => {
    const loaded = await props.service.load()
    if (loaded.includes(id)) props.onUpdated?.(id)
  }
  const install = (target: Consent) =>
    run(
      target.app.id,
      () => {
        setConsent(undefined)
        const { app, token } = target
        followApp(app.id)
        return token === undefined
          ? props.service.install(app.source, app.id, app.permissions)
          : props.service.installStaged(token, app.permissions)
      },
      async () => {
        const { id, name, kind } = target.app
        const loaded = await props.service.load()
        props.onInstalled?.(id)
        if (safeModeOn()) setNotice(`${name} was installed. It stays off while safe mode is on.`)
        else if (kind === 'module' && !loaded.includes(id))
          setFailure(`${name} was installed, but it couldn't start.`)
        else setNotice(`${name} was installed.`)
        followApp(id)
      }
    )
  const cancelConsent = () => {
    const token = consent()?.token
    setConsent(undefined)
    if (token !== undefined) void props.service.discardStaged(token).catch(() => undefined)
  }
  /** Reads a link or a picked folder; a package opens the install dialog, a catalog is listed. */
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
  const update = (app: AppPackage, grants?: readonly string[]) =>
    run(
      app.id,
      () => {
        setUpdating(undefined)
        return grants ? props.service.update(app.id, grants) : props.service.update(app.id)
      },
      async () => {
        await loadUpdate(app.id)
        setNotice(`${app.name} was updated. Restart ADEA to use the new version.`)
      }
    )
  /** An update that asks for more opens a dialog listing what; any other runs at once. */
  const askUpdate = (app: AppPackage) => {
    if (appPackageNewPermissions(app).length > 0) setUpdating(app)
    else void update(app)
  }
  /**
   * Updates every installed app whose new version does not request additional permissions.
   * Apps that ask for new permissions are left for explicit review (opening the first one).
   */
  async function updateAll() {
    if (busy()) return
    const candidates = (state()?.apps ?? []).filter((app) => app.installed && app.updateAvailable)
    if (candidates.length === 0) return
    const autoApps = candidates.filter((app) => appPackageNewPermissions(app).length === 0)
    const needsReview = candidates.filter((app) => appPackageNewPermissions(app).length > 0)
    if (autoApps.length === 0) {
      if (needsReview[0]) setUpdating(needsReview[0])
      return
    }
    setBusy('update-all')
    setFailure(undefined)
    setNotice(undefined)
    poll = setInterval(() => {
      void props.service.state().then(setState, () => undefined)
    }, PROGRESS_POLL_MS)
    let updatedCount = 0
    const failedNames: string[] = []
    try {
      for (const app of autoApps) {
        try {
          setState(await props.service.update(app.id))
          await loadUpdate(app.id)
          updatedCount += 1
        } catch {
          failedNames.push(app.name)
        }
      }
      if (updatedCount > 0) {
        const reviewNote =
          needsReview.length > 0
            ? ` ${needsReview.length} ${needsReview.length === 1 ? 'app needs' : 'apps need'} permission review.`
            : ''
        setNotice(
          `Updated ${updatedCount} ${updatedCount === 1 ? 'app' : 'apps'}. Restart ADEA to use the new versions.${reviewNote}`
        )
      }
      if (failedNames.length > 0) {
        setFailure(`Couldn't update ${failedNames.join(', ')}.`)
      }
      if (needsReview[0]) setUpdating(needsReview[0])
    } finally {
      stopPolling()
      setBusy(undefined)
    }
  }
  const accessApp = () => {
    const id = accessId()
    return id === undefined ? undefined : findApp(id)
  }
  /** How the app runs with these permissions, for its dialogs. */
  const sandboxCopy = (app: AppPackage, permissions: readonly string[]) =>
    appPackageSandboxCopy(app, permissions, state()?.windowsSandbox)
  const setFullAccess = (app: AppPackage, on: boolean) =>
    run(
      FULL_ACCESS,
      () => props.service.setFullAccess!(app.id, on),
      async () => {
        setNotice(
          on
            ? `${app.name} has Full access from the next start. Restart ADEA to apply it.`
            : `${app.name} runs in its sandbox again from the next start.`
        )
      }
    )
  const uninstall = (app: AppPackage, keepData: boolean) =>
    run(
      app.id,
      () => {
        setRemoving(undefined)
        followApp(app.id)
        return props.service.uninstall(app.id, keepData)
      },
      async () => {
        props.service.unload(app.id)
        props.onUninstalled?.(app.id)
        setNotice(
          keepData ? `${app.name} was removed. Its data was kept.` : `${app.name} was removed.`
        )
        followApp(app.id)
      }
    )

  const query = () => props.search.trim().toLowerCase()
  /**
   * What the lists show: apps to install, and installed ones that aren't in the grid (one that
   * failed to load), so they can still be updated or removed.
   */
  const apps = createMemo(() =>
    (state()?.apps ?? []).filter(
      (app) =>
        !(app.installed && props.isLoaded?.(app.id)) &&
        `${app.name} ${app.publisher} ${app.description}`.toLowerCase().includes(query())
    )
  )
  const appSourceKind = (app: AppPackage) =>
    state()?.sources.find((source) => source.id === app.source)?.kind
  const isAdeaSource = (app: AppPackage) => app.source === 'adea' || appSourceKind(app) === 'adea'
  const added = () =>
    apps().filter(
      (app) =>
        !isAdeaSource(app) &&
        !DISCOVERY_SECTIONS.some((section) => section.kind === appSourceKind(app))
    )
  const listed = () => props.listed !== false
  const sectionShown = (kind: string) =>
    listed() &&
    (kind === 'added'
      ? added().length > 0
      : state()?.sources.some((source) => source.kind === kind && source.status === 'ready') ||
        // An installed app that isn't in the grid must stay removable while its source is down.
        apps().some(
          (app) =>
            (kind === 'third-party' || app.installed !== undefined) && appSourceKind(app) === kind
        ))
  /**
   * Install from link rides the Community heading (where outside apps are found), else the first
   * section's, and stands alone when no section shows.
   */
  const linkHost = () =>
    [...DISCOVERY_SECTIONS.map((section) => section.kind), 'added'].find(sectionShown)

  const safeModeOn = () => state()?.safeMode?.on === true
  const setSafeMode = (on: boolean) =>
    run(
      'safe-mode',
      () => props.service.setSafeMode!(on),
      async () => {
        await props.service.load()
        setNotice(
          on
            ? 'Safe mode is on. Restart ADEA to clear anything those apps left running.'
            : 'Safe mode is off. Your apps are back on.'
        )
      }
    )

  // Windows: downloaded apps' helpers run unsandboxed until the owner sets up the sandbox account.
  const setUpWindowsSandbox = () =>
    run(
      'windows-sandbox',
      () => props.service.setUpWindowsSandbox!(),
      async () => {
        if (state()?.windowsSandbox === 'ready')
          setNotice("The Windows sandbox is set up. Downloaded apps' helpers now run inside it.")
        else
          setFailure("The Windows sandbox isn't set up. Downloaded apps keep running without it.")
      }
    )

  const linkButton = () => (
    <div class="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
      <Show when={props.service.setUpWindowsSandbox && state()?.windowsSandbox === 'needs-setup'}>
        <ActionButton
          variant="outline"
          size="sm"
          tooltip="Run downloaded apps' helpers in a locked-down Windows account. Windows asks for admin approval once."
          disabled={busy() !== undefined}
          data-app-packages-windows-sandbox="needs-setup"
          onClick={() => void setUpWindowsSandbox()}
        >
          <ShieldCheck aria-hidden="true" />
          Set up the Windows sandbox
        </ActionButton>
      </Show>
      <Show when={props.service.setSafeMode && state()?.safeMode}>
        <ActionButton
          variant="outline"
          size="sm"
          tooltip={
            safeModeOn()
              ? 'Turn the apps you added or downloaded back on'
              : 'Turn off every app you added or downloaded, for when one breaks ADEA'
          }
          disabled={busy() !== undefined || (safeModeOn() && state()?.safeMode?.forced)}
          data-app-packages-safe-mode={safeModeOn() ? 'on' : 'off'}
          onClick={() => void setSafeMode(!safeModeOn())}
        >
          <ShieldOff aria-hidden="true" />
          {safeModeOn() ? 'Turn off safe mode' : 'Safe mode'}
        </ActionButton>
      </Show>
      <ActionButton
        variant="outline"
        size="sm"
        tooltip="Install an app or add a catalog from a link or a folder"
        disabled={busy() !== undefined}
        onClick={() => setLinkOpen(true)}
      >
        <Link aria-hidden="true" />
        Install from link
      </ActionButton>
    </div>
  )

  const sectionHeading = (input: { id: string; title: string; about?: string; kind: string }) => (
    <div class="flex flex-wrap items-center gap-1">
      <Heading as="h2" size="section" id={input.id}>
        {input.title}
      </Heading>
      <Show when={input.about}>
        {(about) => (
          <ActionButton
            variant="ghost"
            size="icon-xs"
            aria-label={`About ${input.title} apps`}
            tooltip={`${about()} ${APP_PACKAGE_SANDBOX_COPY}`}
            data-app-packages-about={input.kind}
          >
            <Info aria-hidden="true" />
          </ActionButton>
        )}
      </Show>
      <Show when={linkHost() === input.kind}>{linkButton()}</Show>
    </div>
  )

  return (
    <div class="flex flex-col gap-8" data-app-packages="">
      <Show
        when={
          (listed() && !reading() && state() && apps().length === 0 && query()) ||
          (listed() && state() && !linkHost())
        }
      >
        <div class="flex min-w-0 flex-col gap-1 wrap-anywhere" data-app-packages-messages="">
          <Show when={listed() && !reading() && state() && apps().length === 0 && query()}>
            <Text variant="caption">No apps to install match this search.</Text>
          </Show>
          <Show when={listed() && state() && !linkHost()}>
            <div class="flex">{linkButton()}</div>
          </Show>
        </div>
      </Show>

      <Show when={listed() && reading() && !sectionShown('community')}>
        <div class="flex justify-center py-4" data-app-packages-reading="">
          <Spinner aria-label="Reading app sources" />
        </div>
      </Show>

      <For each={DISCOVERY_SECTIONS}>
        {(section) => {
          const listings = () => apps().filter((app) => appSourceKind(app) === section.kind)
          const headingId = `workspace-app-library-${section.kind}`
          return (
            <Show when={sectionShown(section.kind)}>
              <section
                class="flex flex-col gap-3"
                aria-labelledby={headingId}
                data-app-packages-community={section.kind === 'community' ? '' : undefined}
              >
                {sectionHeading({
                  id: headingId,
                  title: section.title,
                  about: section.about,
                  kind: section.kind,
                })}
                <Show
                  when={listings().length > 0}
                  fallback={
                    <Text variant="caption">
                      No {section.kind} apps to install{query() ? ' match this search' : ''}.
                    </Text>
                  }
                >
                  <AppPackageGrid
                    apps={listings}
                    inDiscovery={true}
                    busy={busy}
                    onInstall={(app) => setConsent({ app })}
                    onUpdate={(app) => askUpdate(app)}
                    onRemove={(app) => setRemoving(app)}
                  />
                </Show>
              </section>
            </Show>
          )
        }}
      </For>

      <Show when={sectionShown('added')}>
        <section class="flex flex-col gap-3" aria-labelledby="workspace-app-library-added">
          {sectionHeading({
            id: 'workspace-app-library-added',
            title: 'Added catalogs',
            kind: 'added',
          })}
          <AppPackageGrid
            apps={added}
            inDiscovery={false}
            busy={busy}
            onInstall={(app) => setConsent({ app })}
            onUpdate={(app) => askUpdate(app)}
            onRemove={(app) => setRemoving(app)}
          />
        </section>
      </Show>

      <Show when={consent()} keyed>
        {({ app, token }) => (
          <ModalDialog
            open
            onClose={cancelConsent}
            title={`Install ${app.name}?`}
            size="fit"
            class="max-w-lg"
            footer={
              <>
                <Button variant="ghost" onClick={cancelConsent}>
                  Cancel
                </Button>
                <Button
                  disabled={busy() !== undefined}
                  onClick={() => void install({ app, token })}
                >
                  {app.publisherTrusted === false ? 'Trust and install' : 'Install'}
                </Button>
              </>
            }
          >
            <div class="flex min-w-0 flex-col gap-3 wrap-anywhere" data-step="consent">
              <AppPackageSummary
                app={app}
                version={app.available?.version}
                bytes={app.available?.bytes}
              />
              <div class="flex flex-col gap-1">
                <Text variant="caption">{app.description}</Text>
                <Show when={app.origin}>
                  {(origin) => <Text variant="caption">From {origin()}</Text>}
                </Show>
              </div>
              <Show when={app.publisherTrusted === false}>
                <div class="flex flex-col gap-1" data-trust-publisher="">
                  <Text variant="label">Trust {app.publisher}?</Text>
                  <Text variant="caption">
                    Nobody reviewed this app. Install it only if you trust who made it. Apps from{' '}
                    {app.publisher} install without this question from now on.
                  </Text>
                </div>
              </Show>
              <Switch>
                <Match when={sandboxCopy(app, app.permissions)}>
                  {(copy) => (
                    <Text variant="caption" data-sandboxed="">
                      {copy()}
                    </Text>
                  )}
                </Match>
                <Match when={app.runtime === undefined && !app.verified}>
                  <div class="flex flex-col gap-1" data-unverified-warning="">
                    <Text variant="label">Unverified app</Text>
                    <Text variant="caption">
                      It runs inside ADEA with your access: it can read your files, run commands and
                      use the network. What it lists below is what it says it needs, not a limit.
                      Install it only if you trust where it came from.
                    </Text>
                  </div>
                </Match>
              </Switch>
              <Show
                when={app.permissions.length > 0}
                fallback={<Text variant="caption">It asks for no permissions.</Text>}
              >
                <div class="flex flex-col gap-1">
                  <Text variant="caption">
                    {app.runtime === 'page' ? 'It asks to:' : 'It will be able to:'}
                  </Text>
                  <ul class="list-disc ps-5" aria-label={`${app.name} permissions`}>
                    <For each={app.permissions}>
                      {(permission) => (
                        <li>
                          <Text variant="caption">{appPermissionCopy(permission)}</Text>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
            </div>
          </ModalDialog>
        )}
      </Show>

      <Show when={updating()} keyed>
        {(app) => (
          <ModalDialog
            open
            onClose={() => setUpdating(undefined)}
            title={`Update ${app.name}?`}
            size="fit"
            class="max-w-lg"
            footer={
              <>
                <Button variant="ghost" onClick={() => setUpdating(undefined)}>
                  Cancel
                </Button>
                <Button
                  variant="outline"
                  disabled={busy() !== undefined}
                  onClick={() => void update(app, [])}
                >
                  Update without them
                </Button>
                <Button
                  disabled={busy() !== undefined}
                  onClick={() => void update(app, appPackageNewPermissions(app))}
                >
                  Allow and update
                </Button>
              </>
            }
          >
            <div class="flex min-w-0 flex-col gap-3 wrap-anywhere" data-step="update-permissions">
              <AppPackageSummary app={app} version={app.available?.version} />
              <Show
                when={sandboxCopy(app, [
                  ...(app.installed?.grants ?? []),
                  ...appPackageNewPermissions(app),
                ])}
              >
                {(copy) => (
                  <Text variant="caption" data-sandboxed="">
                    {copy()}
                  </Text>
                )}
              </Show>
              <div class="flex flex-col gap-1">
                <Text variant="caption">The new version also asks to:</Text>
                <ul class="list-disc ps-5" aria-label={`${app.name} new permissions`}>
                  <For each={appPackageNewPermissions(app)}>
                    {(permission) => (
                      <li>
                        <Text variant="caption">{appPermissionCopy(permission)}</Text>
                      </li>
                    )}
                  </For>
                </ul>
                <Text variant="caption">
                  Without them it updates, but the parts that need them won't work.
                </Text>
              </div>
            </div>
          </ModalDialog>
        )}
      </Show>

      {/* Not keyed: a new state (every poll, the switch itself) updates the open dialog in place. */}
      <Show when={accessApp()}>
        {(app) => (
          <ModalDialog
            open
            onClose={() => setAccessId(undefined)}
            title={`Access for ${app().name}`}
            size="fit"
            class="max-w-lg"
          >
            <div class="flex min-w-0 flex-col gap-3 wrap-anywhere" data-step="access">
              <AppPackageSummary app={app()} version={app().installed?.version} />
              {/* With Full access on, the switch below says how it runs. */}
              <Show when={!app().fullAccess && sandboxCopy(app(), app().installed?.grants ?? [])}>
                {(copy) => (
                  <Text variant="caption" data-sandboxed="">
                    {copy()}
                  </Text>
                )}
              </Show>
              <Show
                when={(app().installed?.grants.length ?? 0) > 0}
                fallback={<Text variant="caption">It has no permissions.</Text>}
              >
                <div class="flex flex-col gap-1">
                  <Text variant="caption">It can:</Text>
                  <ul class="list-disc ps-5" aria-label={`${app().name} granted permissions`}>
                    <For each={app().installed?.grants ?? []}>
                      {(permission) => (
                        <li>
                          <Text variant="caption">{appPermissionCopy(permission)}</Text>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
              <div class="flex items-start justify-between gap-4" data-full-access="">
                <div class="flex min-w-0 flex-col gap-1">
                  <Text variant="label">Full access</Text>
                  <Text variant="caption">
                    {state()?.policy?.fullAccess === false
                      ? 'Your organization turned Full access off.'
                      : APP_PACKAGE_FULL_ACCESS_COPY}
                  </Text>
                </div>
                <Toggle
                  checked={app().fullAccess === true}
                  // Left enabled while it switches: a disabled control drops the keyboard focus.
                  disabled={
                    (busy() !== undefined && busy() !== FULL_ACCESS) ||
                    (state()?.policy?.fullAccess === false && !app().fullAccess)
                  }
                  onChange={(checked: boolean) => void setFullAccess(app(), checked)}
                  aria-label={`Full access for ${app().name}`}
                  children={false}
                />
              </div>
            </div>
          </ModalDialog>
        )}
      </Show>

      <Show when={removing()} keyed>
        {(app) => (
          <ModalDialog
            open
            onClose={() => setRemoving(undefined)}
            title={`Uninstall ${app.name}?`}
            size="fit"
            class="max-w-lg"
            footer={
              <>
                <Button variant="ghost" onClick={() => setRemoving(undefined)}>
                  Cancel
                </Button>
                <Button
                  variant="outline"
                  disabled={busy() !== undefined}
                  onClick={() => void uninstall(app, true)}
                >
                  Uninstall
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy() !== undefined}
                  onClick={() => void uninstall(app, false)}
                >
                  Uninstall and delete data
                </Button>
              </>
            }
          >
            <div class="flex min-w-0 flex-col gap-3 wrap-anywhere" data-step="uninstall">
              <AppPackageSummary app={app} version={app.installed?.version} />
              <Text variant="caption">
                Uninstall keeps its data, so a reinstall picks up where it left off.
              </Text>
            </div>
          </ModalDialog>
        )}
      </Show>

      <ModalDialog
        open={linkOpen()}
        onClose={() => setLinkOpen(false)}
        title="Install from link"
        class="max-w-lg"
      >
        <form
          class="flex flex-wrap items-center gap-2"
          data-step="link"
          onSubmit={(event) => {
            event.preventDefault()
            void addLink()
          }}
        >
          <Input
            aria-label="App or catalog link"
            class="min-w-48 flex-1"
            type="url"
            autocomplete="off"
            spellcheck={false}
            placeholder="https://"
            value={link()}
            // Read-only, not disabled, while it is read: a refused link keeps the focus to be fixed.
            readonly={busy() !== undefined}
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
        </form>
      </ModalDialog>
    </div>
  )
}
