/*
 * The project picker: T3 Code's add-project command palette, ported to Solid
 * and Adea's component library.
 *
 * Ported from T3 Code (https://github.com/pingdotgg/t3code):
 *   apps/web/src/components/CommandPalette.tsx (the add-project sources, folder
 *     browsing, Tab completion, Enter / ⌘Enter, Backspace to go back)
 *   apps/web/src/components/CommandPalette.logic.ts (buildBrowseGroups)
 *   apps/web/src/components/CommandPaletteAddProject.tsx (the submit button)
 * MIT License, Copyright (c) 2026 T3 Tools Inc. The path logic it shares lives
 * in ./t3-browse-path.ts with the full license text.
 *
 * Changes from upstream: Solid and @adea-ai/ui Command / Button / Kbd in place
 * of React and Base UI; one device (no environment picker); sources are New
 * project, Local folder, GitHub repository, GitLab repository and Git URL (the
 * catch-all for any other forge); and every call goes
 * through the Dev Runtime: `dev.project.browse` lists folder names,
 * `dev.project.authorizeRoot` + `dev.project.import` add a folder,
 * `dev.github.repositories` / `dev.gitlab.repositories` + `dev.project.clone` add a
 * hosted repository, and
 * `dev.project.createNew` starts New project's Git repository on the host. Folders
 * this device already authorized are offered first, then folders found under home and the
 * usual code folders (./folder-discovery.ts), so a plain search finds a folder on disk. A path
 * pasted from Finder or a shell replaces the query (T3's resolvePastedPath).
 *
 * Picking a folder adds it and closes the palette: Enter or a click on a listed folder, Enter on a
 * typed path, or the native folder panel. Tab (or →, or the row's chevron) opens a listed folder to
 * browse inside it. The folder typeahead is the one every path field shares
 * (../path-picker/path-browser.ts).
 *
 * The project is named after what was picked: a folder by its last path
 * segment, a repository by its name. Without a workspace service (or when it
 * cannot be reached) the project is added on this device under a client id.
 */
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import type { DevCommand, DevOperation, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  CommandDialog,
  CommandGroup,
  CommandHint,
  CommandInput,
  CommandItem,
  CommandList,
  CommandStatus,
} from '@adea-ai/ui/components/ui/command'
import { Kbd, KbdGroup } from '@adea-ai/ui/components/ui/kbd'
import {
  ArrowLeft,
  ChevronRight,
  CornerLeftUp,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Globe,
  Plus,
  Server,
} from '@lucide/solid'
import { For, Show, createMemo, createSignal, onCleanup, onSettled, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { buildDevCommand } from '../browser/command'
import { FileTypeIcon } from '../file-icons/file-icon'
import { createPathBrowser, type PathBrowseListing } from '../path-picker/path-browser'
import { GitHubMark, GitLabMark } from './forge-marks'
import {
  filterRepositories,
  managedCloneBodyFor,
  repositoryRows,
  type GitHubImportRow,
  type HostedForge,
} from './github-import-model'
import {
  clampProjectName,
  filterFolders,
  isRootAlreadyBound,
  parseGitRemote,
  projectNameFromRemote,
  projectNameFromRepository,
  type PickerRemote,
} from './project-picker-model'
import { pickerErrorText } from './project-picker-errors'
import { bookmarkRows, importBodyFor, type ScanBookmarkRow } from './scan-preview-model'
import { discoverFolders, searchDiscoveredFolders, type DiscoveredFolder } from './folder-discovery'
import {
  inferProjectTitleFromPath,
  normalizePastedCloneUrl,
  resolvePastedPath,
  type FilesystemBrowseEntry,
} from './t3-browse-path'

export type ProjectPickerProps = Readonly<{
  scope: Scope
  execute(command: DevCommand): Promise<DevReply>
  announce(message: string): void
  /** The host's native folder picker ("Open in Finder"); omitted where there is none. */
  pickFolder?: () => Promise<string | null | undefined>
  /**
   * The project to bind, when the picker adds code to a project that already
   * exists. Without it the picker creates the project, named after the pick.
   */
  project?: Readonly<{ id: string; name: string }>
  /**
   * Creates the workspace project and answers its id. With `id` the project takes that client id
   * (the one its local binding is keyed by), so the create and the bind run side by side.
   */
  onCreateProject?: (name: string, options?: ProjectCreateOptions) => Promise<string>
  /**
   * The host takes the add over as soon as it is picked: the picker closes at once, and the host
   * shows the project while it is created and bound (`ProjectAddStarted`). Without it the picker
   * waits for the add and stays open on a failure.
   */
  onAddStarted?: (add: ProjectAddStarted) => void
  /**
   * Frees a folder a project the workspace no longer lists still holds on this device, so it can
   * be added again. Answers why not when a listed project holds it.
   */
  releaseBoundRoot?: (
    root: Readonly<{ canonicalRoot: string; rootBookmarkId?: string }>
  ) => Promise<Readonly<{ ok: true } | { ok: false; message: string }>>
  /** A path to start in (a directory typed in project settings). */
  initialQuery?: string
  /**
   * The other machines a new project can be on (adea#326), each a source of its own. Picking one
   * closes the palette and hands the machine over, whose folders are approved and browsed there.
   */
  machines?: readonly Readonly<{ machine: string; title: string; connected: boolean }>[]
  onPickMachine?: (machine: string) => void
  /**
   * The picker runs on another of the person's machines (`scope` is that machine's): it offers
   * only that machine's folders, browsed and approved there. Cloning and New project stay with
   * the machine's own window, which holds its forge sign-ins.
   */
  remoteTitle?: string
  /** Code was bound to the project; its id when the picker knows it. */
  onImported(projectId: string | undefined): void
  /** A project was created without code. */
  onCreated?: (projectId: string) => void
  onClose(): void
}>

export type ProjectCreateOptions = Readonly<{
  /** The client-minted project id; the host mints one without it. */
  id?: string
  sourceKind?: 'none' | 'repository'
}>

/** What the outcome of a project add carries back to its host. */
export type ProjectAddOutcome = Readonly<
  { ok: true; message: string } | { ok: false; message: string }
>

/** An add the host took over: shown at once, settled in the background. */
export type ProjectAddStarted = Readonly<{
  projectId: string
  name: string
  /** Code is being bound to a project that already exists; nothing is created. */
  existing: boolean
  /**
   * The workspace project's create: `created`, `failed`, or `none` when there is nothing to create
   * (an existing project, a retry, or a host without a workspace service).
   */
  created: Promise<'created' | 'failed' | 'none'>
  /** The bind: the folder or repository joined to the project, or why it did not. */
  bound: Promise<ProjectAddOutcome>
}>

type View = 'sources' | 'new' | HostedForge | 'url'

type Listing<T> =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'ready'; rows: readonly T[] }>

const VIEW_TITLES: Readonly<Record<Exclude<View, 'sources'>, string>> = {
  new: 'New project',
  github: 'GitHub repository',
  gitlab: 'GitLab repository',
  url: 'Git URL',
}

/** The hosted forges' names, listing reads and marks, in the order the picker offers them. */
const FORGES: Readonly<
  Record<
    HostedForge,
    Readonly<{
      name: string
      operation: 'dev.github.repositories' | 'dev.gitlab.repositories'
      Mark: (props: { class?: string }) => JSX.Element
    }>
  >
> = {
  github: { name: 'GitHub', operation: 'dev.github.repositories', Mark: GitHubMark },
  gitlab: { name: 'GitLab', operation: 'dev.gitlab.repositories', Mark: GitLabMark },
}

const isForgeView = (view: View): view is HostedForge => view === 'github' || view === 'gitlab'

/** T3's add-project starting point: the home directory. */
const INITIAL_BROWSE_QUERY = '~/'
const BROWSE_ADD_VALUE = 'browse:add'

const ITEM_ICON = 'size-4 shrink-0 text-muted-foreground'
/** Folder and project icons carry the accent, like the sidebar's project rows. */
const FOLDER_ICON = 'size-4 shrink-0 text-primary'
/** Forge marks follow the text colour. */
const MARK_ICON = 'size-4 shrink-0 text-foreground'

const isMac = () => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)

const unavailable = (
  operation: DevOperation,
  message = 'The runtime is unavailable.'
): DevReply => ({
  schemaVersion: 1,
  operation,
  requestId: '',
  ok: false,
  error: { code: 'unavailable', retryable: true, message },
})

function PickerItem(props: {
  value: string
  icon: JSX.Element
  title: string
  description?: JSX.Element
  /** A control at the row's end, such as a folder's Open chevron. */
  trailing?: JSX.Element
  disabled?: boolean
  onSelect(): void
}) {
  return (
    <CommandItem
      value={props.value}
      title={props.title}
      disabled={props.disabled}
      onSelect={() => props.onSelect()}
      // T3: a row keeps focus in the input, so typing and Backspace carry on after a click.
      onMouseDown={(event: MouseEvent) => event.preventDefault()}
    >
      {props.icon}
      <span class="flex min-w-0 flex-1 items-baseline gap-2">
        <span class="truncate text-sm text-foreground">{props.title}</span>
        <Show when={props.description}>
          <span class="min-w-1/4 flex-1 truncate text-end text-xs text-muted-foreground">
            {props.description}
          </span>
        </Show>
      </span>
      {props.trailing}
    </CommandItem>
  )
}

/** A typed remote's row mark: its forge's logo when known, else the any-host globe. */
function RemoteMark(props: { remote: PickerRemote }) {
  return (
    <Show
      when={props.remote.provider !== 'other' && (props.remote.provider as HostedForge)}
      keyed
      fallback={<Globe class={ITEM_ICON} aria-hidden="true" />}
    >
      {(forge) => {
        const Mark = FORGES[forge].Mark
        return <Mark class={MARK_ICON} />
      }}
    </Show>
  )
}

/** Adds whose workspace project may or may not have been made, by workspace and source. */
const unansweredAdds = new Map<string, { projectId: string; bound: Promise<ProjectAddOutcome> }>()
/** Whether the server refused the create, so nothing was made. A lost answer has no such status. */
const answered = (error: unknown) => {
  const status = (error as { status?: unknown } | undefined)?.status
  return typeof status === 'number' && status >= 400 && status < 500
}

export function ProjectPicker(props: ProjectPickerProps) {
  const [view, setView] = createSignal<View>('sources')
  const [query, setQuery] = createSignal(untrack(() => props.initialQuery ?? ''))
  const [highlighted, setHighlighted] = createSignal('')
  const [folders, setFolders] = createSignal<Listing<ScanBookmarkRow>>({ status: 'loading' })
  const [repositoryListings, setRepositoryListings] = createSignal<
    Partial<Record<HostedForge, Listing<GitHubImportRow>>>
  >({})
  /** The open forge view's listing; undefined outside one or before it loads. */
  const repositories = () => {
    const current = view()
    return isForgeView(current) ? repositoryListings()[current] : undefined
  }
  const [busy, setBusy] = createSignal<string>()
  const [picking, setPicking] = createSignal(false)
  const [error, setError] = createSignal('')
  // A browse step resets to the explicit typed-path action: automatic highlighting never chooses
  // a directory on the person's behalf.
  const [moved, setMoved] = createSignal(false)
  /** A native folder pick that answers after the picker closed must add nothing. */
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  /**
   * The project this picker created, kept when its source failed to bind, so a retry binds
   * the same project instead of creating a duplicate.
   */
  let createdProjectId: string | undefined

  let input: HTMLInputElement | undefined
  // The field is disabled while a source is added; a failed add gives the keyboard back to it.
  const holdBusy = keepFocusWhile(setBusy, () => input)
  /** Replace the query from code and keep the caret at its end, as T3 does across browse steps. */
  const replaceQuery = (next: string) => {
    setQuery(next)
    queueMicrotask(() => {
      if (!input) return
      input.focus()
      input.setSelectionRange(next.length, next.length)
    })
  }

  const run = (operation: DevOperation, body: Record<string, unknown>): Promise<DevReply> =>
    props
      .execute(buildDevCommand({ operation, scope: props.scope, body }))
      .catch(() => unavailable(operation))

  const loadFolders = async () => {
    // Folders of removed projects stay in the listing, so the ones in use can be past a page.
    const items: Record<string, unknown>[] = []
    let cursor: string | undefined
    do {
      const reply = await run('dev.project.bookmarks', cursor === undefined ? {} : { cursor })
      if (!reply.ok) {
        setFolders({ status: 'failed', message: pickerErrorText(reply.error) })
        return
      }
      const page = reply.value as {
        items: readonly Record<string, unknown>[]
        nextCursor?: string
      }
      items.push(...page.items)
      cursor = page.nextCursor
    } while (cursor !== undefined)
    setFolders({
      status: 'ready',
      rows: bookmarkRows(items).filter((row) => row.state === 'active'),
    })
  }

  const loadRepositories = async (forge: HostedForge) => {
    const state = repositoryListings()[forge]
    if (state?.status === 'ready' || state?.status === 'loading') return
    const put = (listing: Listing<GitHubImportRow>) =>
      setRepositoryListings((current) => ({ ...current, [forge]: listing }))
    put({ status: 'loading' })
    const reply = await run(FORGES[forge].operation, {})
    if (!reply.ok) {
      put({ status: 'failed', message: pickerErrorText(reply.error, forge) })
      return
    }
    put({ status: 'ready', rows: repositoryRows(reply.value as readonly unknown[]) })
  }

  /** `dev.project.browse` for the shared folder typeahead: one listing per directory, cached. */
  const browseFolders = async (directoryPath: string): Promise<PathBrowseListing> => {
    const reply = await run('dev.project.browse', { partialPath: directoryPath })
    if (!reply.ok) throw new Error(pickerErrorText(reply.error))
    return reply.value as PathBrowseListing
  }
  const browser = createPathBrowser({
    query,
    browse: () => browseFolders,
    enabled: () => view() === 'sources',
  })

  /** Folders found under home and the usual code folders, for a plain search. */
  const [discovered, setDiscovered] = createSignal<readonly DiscoveredFolder[]>([])
  const homePath = () => {
    const home = browser.cache().get('~/')
    return home?.status === 'ready' ? home.parentPath : undefined
  }
  const discover = async () => {
    const found = await discoverFolders(async (directoryPath) => {
      // Home goes through the browse cache, so Local folder opens on it without a wait.
      if (directoryPath === '~/') {
        const home = await browser.load(directoryPath)
        return home?.status === 'ready' ? home.rows : undefined
      }
      const reply = await run('dev.project.browse', { partialPath: directoryPath })
      return reply.ok
        ? (reply.value as { entries: readonly FilesystemBrowseEntry[] }).entries
        : undefined
    })
    if (!disposed) setDiscovered(found)
  }

  onSettled(() => {
    void loadFolders()
    void discover()
  })

  // ── Browse state (T3's getFilesystemBrowsePath over the current query) ──────
  // The shared typeahead lists the directory the query names; typing within it only filters.
  const browsePath = browser.path
  const isBrowsing = () => view() === 'sources' && browser.isBrowsing()
  const browseListing = () => (isBrowsing() ? browser.listing() : undefined)
  const browse = browser.matches

  /**
   * The absolute folder the typed path names: the listed directory itself for
   * a trailing separator, else the listed entry that matches the last segment.
   * A folder that does not exist yet resolves to nothing (T3 creates it; Adea
   * adds existing folders only).
   */
  const resolvedBrowseFolder = browser.resolved

  /** Open a listed folder to browse inside it (Tab, →, or the row's chevron). */
  const browseTo = (name: string) => {
    setHighlighted('')
    setMoved(false)
    replaceQuery(browser.into(name))
  }
  const browseUp = () => {
    const parentPath = browsePath().parentPath
    if (parentPath === null) return
    setHighlighted('')
    setMoved(false)
    replaceQuery(parentPath)
  }

  const open = (next: View) => {
    setError('')
    replaceQuery('')
    setHighlighted('')
    setView(next)
    if (isForgeView(next)) void loadRepositories(next)
  }
  const back = () => {
    setError('')
    replaceQuery('')
    setHighlighted('')
    setView('sources')
  }

  /**
   * Create the project (unless one is being bound), then bind the source to
   * it. The workspace service is not a precondition for local work: when it
   * cannot create the project the source is still added on this device.
   */
  const add = async (
    name: string,
    /** Which source it is, so adding it again after a lost answer is the same add. */
    source: string,
    bind: (projectId: string) => Promise<DevReply>,
    done: string | ((value: unknown) => string)
  ): Promise<void> => {
    if (busy()) return
    const projectName = clampProjectName(name)
    if (projectName === '') {
      setError('That source has no name to give the project.')
      return
    }
    const describe = (value: unknown) => (typeof done === 'string' ? done : done(value))
    if (props.onAddStarted) {
      // Instant: the picker closes now and the host shows the project while the workspace
      // project is created and the source bound, side by side (the binding is keyed by the
      // client-minted id, so neither waits for the other).
      // An add whose workspace project may have been made although its answer was lost is taken up
      // again: the same id gets the project that is there, and a source already bound stays bound.
      const fresh = !props.project && !createdProjectId
      const attempt = `${props.scope?.workspaceId}:${source}`
      const before = fresh ? unansweredAdds.get(attempt) : undefined
      const projectId =
        props.project?.id ?? createdProjectId ?? before?.projectId ?? crypto.randomUUID()
      const createProject = props.onCreateProject
      const bindNow = () =>
        bind(projectId)
          .catch(() =>
            unavailable('dev.project.import', 'The runtime answered with something unexpected.')
          )
          .then((reply): ProjectAddOutcome =>
            reply.ok
              ? { ok: true, message: describe(reply.value) }
              : {
                  ok: false,
                  message: `Could not add ${projectName}: ${pickerErrorText(reply.error)}`,
                }
          )
      const bound = before
        ? before.bound.then((outcome) => (outcome.ok ? outcome : bindNow()))
        : bindNow()
      const created: ProjectAddStarted['created'] =
        !fresh || !createProject
          ? Promise.resolve('none')
          : createProject(projectName, { id: projectId, sourceKind: 'repository' }).then(
              () => {
                unansweredAdds.delete(attempt)
                return 'created' as const
              },
              (reason: unknown) => {
                if (answered(reason)) unansweredAdds.delete(attempt)
                else unansweredAdds.set(attempt, { projectId, bound })
                return 'failed' as const
              }
            )
      props.onAddStarted({
        projectId,
        name: projectName,
        existing: Boolean(props.project),
        created,
        bound,
      })
      props.onClose()
      return
    }
    holdBusy(projectName)
    setError('')
    let projectId = props.project?.id ?? createdProjectId
    let created = false
    if (!projectId && props.onCreateProject) {
      projectId = await props.onCreateProject(projectName).then(
        (id) => {
          created = true
          createdProjectId = id
          return id
        },
        () => undefined
      )
    }
    // A reply the runtime shaped wrong is a failed add, never an unhandled rejection.
    // Without a workspace project the binding mints the id; it still names the project to open.
    const boundId = projectId ?? crypto.randomUUID()
    const reply = await bind(boundId).catch(() =>
      unavailable('dev.project.import', 'The runtime answered with something unexpected.')
    )
    if (reply.ok) setBusy(undefined)
    else {
      holdBusy(undefined)
      // A created project stays, without code; the picker stays open for another source.
      if (created && projectId) props.onCreated?.(projectId)
      const refusal = `Could not add ${projectName}: ${pickerErrorText(reply.error)}`
      setError(refusal)
      props.announce(refusal)
      return
    }
    props.announce(typeof done === 'string' ? done : done(reply.value))
    // A host that cannot create a workspace project still gets the client-minted id to open the
    // local binding. Without a workspace service at all, the binding stays local and there is no
    // project id to report.
    props.onImported(props.onCreateProject ? boundId : projectId)
    props.onClose()
  }

  /**
   * Binds a folder to the project: its authorized bookmark (minted now unless one is given), then
   * `dev.project.import`. A folder a project the workspace no longer lists still holds (one that
   * was removed while its binding stayed) is freed and authorized again, so adding it back binds
   * it to the new project instead of leaving that project without a folder.
   */
  const bindFolder = async (
    projectId: string,
    absolutePath: string,
    rootBookmarkId?: string
  ): Promise<DevReply> => {
    const attempt = async (
      known?: string
    ): Promise<Readonly<{ reply: DevReply; bookmarkId?: string; canonicalRoot: string }>> => {
      let bookmarkId = known
      let canonicalRoot = absolutePath
      if (!bookmarkId) {
        const authorized = await run('dev.project.authorizeRoot', { absolutePath })
        if (!authorized.ok) return { reply: authorized, canonicalRoot }
        const record = authorized.value as { id?: unknown; canonicalRoot?: unknown } | undefined
        if (typeof record?.id !== 'string')
          return { reply: unavailable('dev.project.authorizeRoot'), canonicalRoot }
        bookmarkId = record.id
        if (typeof record.canonicalRoot === 'string') canonicalRoot = record.canonicalRoot
      }
      return {
        reply: await run('dev.project.import', importBodyFor(bookmarkId, projectId)),
        bookmarkId,
        canonicalRoot,
      }
    }
    const first = await attempt(rootBookmarkId)
    const failure = first.reply
    const release = props.releaseBoundRoot
    if (failure.ok || !release || !isRootAlreadyBound(failure.error)) return failure
    const released = await release({
      canonicalRoot: first.canonicalRoot,
      ...(first.bookmarkId ? { rootBookmarkId: first.bookmarkId } : {}),
    }).catch(() => ({ ok: false as const, message: failure.error.message }))
    if (!released.ok) return { ...failure, error: { ...failure.error, message: released.message } }
    // Freeing the folder revoked its old bookmark: authorize it again for the new project.
    return (await attempt()).reply
  }

  const addFolder = (absolutePath: string) => {
    const name = inferProjectTitleFromPath(absolutePath)
    return add(
      name,
      `folder:${absolutePath}`,
      (projectId) => bindFolder(projectId, absolutePath),
      `Added ${name}.`
    )
  }

  const addAuthorizedFolder = (folder: ScanBookmarkRow) =>
    add(
      inferProjectTitleFromPath(folder.canonicalRoot) || folder.label,
      `folder:${folder.canonicalRoot}`,
      (projectId) => bindFolder(projectId, folder.canonicalRoot, folder.id),
      `Added ${folder.label}.`
    )

  /** Enter on a typed path adds the folder it names, waiting for its listing when it is still
   * on its way, so Enter right after typing or pasting a path adds it and closes. */
  const submitBrowsePath = async () => {
    const folder = resolvedBrowseFolder() ?? (await browser.resolve())
    if (disposed) return
    if (folder) void addFolder(folder)
    else
      setError(
        browseListing()?.status === 'failed'
          ? (browseListing() as { message: string }).message
          : 'No folder by that name here. Pick one from the list.'
      )
  }

  const cloneRepository = (row: GitHubImportRow, forge: HostedForge) =>
    add(
      projectNameFromRepository(row.nameWithOwner),
      `${forge}:${row.nameWithOwner}`,
      async (projectId) => {
        const body = managedCloneBodyFor(row, projectId, forge)
        return body ? run('dev.project.clone', { ...body }) : unavailable('dev.project.clone')
      },
      `Cloned ${row.nameWithOwner}.`
    )

  const cloneRemote = (remote: PickerRemote) =>
    add(
      projectNameFromRemote(remote),
      `remote:${JSON.stringify(remote)}`,
      (projectId) =>
        run('dev.project.clone', { projectId, mode: 'managed', remote: { ...remote } }),
      `Cloned ${remote.ownerPath}/${remote.repository}.`
    )

  /** T3's New project: the host starts a Git repository named after it under ~/Adea/Projects. */
  const createNewProject = (name: string) => {
    const projectName = clampProjectName(name)
    return add(
      projectName,
      `new:${projectName}`,
      (projectId) => run('dev.project.createNew', { projectId, name: projectName }),
      (value) => {
        const created = value as { workspaceRoot?: string; commitError?: string }
        if (!created.commitError)
          return `Created ${projectName} in ${created.workspaceRoot ?? 'your projects folder'}.`
        // Worktree sessions need that commit, so everyone is told, not only a screen reader.
        const title = `Created ${projectName} without a first commit`
        notifyWarning(title, { description: created.commitError })
        return `${title}: ${created.commitError}`
      }
    )
  }

  /** T3's "Open in Finder" footer action: the host's native panel. */
  const openInFileManager = async () => {
    if (!props.pickFolder || picking()) return
    setPicking(true)
    let picked: string | null | undefined
    try {
      picked = await props.pickFolder()
    } catch {
      picked = undefined
    }
    if (disposed) return
    setPicking(false)
    if (picked) await addFolder(picked)
  }

  const typedRemote = createMemo(() =>
    (view() === 'sources' && isBrowsing()) || props.remoteTitle !== undefined
      ? undefined
      : parseGitRemote(normalizePastedCloneUrl(query()))
  )
  const matchingFolders = createMemo(() => {
    const state = folders()
    return state.status === 'ready' && !isBrowsing() ? filterFolders(state.rows, query()) : []
  })
  /** Folders on this device that match a plain search and are not already a recent folder. */
  const matchingDiscovered = createMemo(() => {
    if (view() !== 'sources' || isBrowsing() || typedRemote()) return []
    const state = folders()
    const recent = new Set(
      state.status === 'ready' ? state.rows.map((row) => row.canonicalRoot) : []
    )
    return searchDiscoveredFolders(discovered(), query(), { exclude: recent })
  })
  /** A found folder's place, home shortened to ~. */
  const displayPath = (fullPath: string) => {
    const home = homePath()
    return home && (fullPath === home || fullPath.startsWith(`${home}/`))
      ? `~${fullPath.slice(home.length)}`
      : fullPath
  }
  const matchingRepositories = createMemo(() => {
    const state = repositories()
    return state?.status === 'ready' ? filterRepositories(state.rows, query()) : []
  })

  const canCreateNamed = () => !props.project
  /** On another machine only its folders are offered (`remoteTitle`). */
  const onOtherMachine = () => props.remoteTitle !== undefined

  /** Cloning runs where the forge sign-ins are, so only this computer offers it. */
  const hostedSources = () => [
    {
      value: 'source:github',
      terms: 'github repository repo clone remote git',
      icon: <GitHubMark class={MARK_ICON} />,
      title: 'GitHub repository',
      description: 'Clone owner/repo from GitHub',
      run: () => open('github'),
    },
    {
      value: 'source:gitlab',
      terms: 'gitlab repository repo project group clone remote git',
      icon: <GitLabMark class={MARK_ICON} />,
      title: 'GitLab repository',
      description: 'Clone group/project from GitLab',
      run: () => open('gitlab'),
    },
    {
      value: 'source:url',
      terms:
        'git url clone remote repository repo any forge host bitbucket gitea codeberg ssh https',
      icon: <Globe class={ITEM_ICON} aria-hidden="true" />,
      title: 'Git URL',
      description: 'Clone from any Git host',
      run: () => open('url'),
    },
  ]

  const sources = createMemo(() => {
    if (isBrowsing() || typedRemote()) return []
    const needle = query().trim().toLowerCase()
    const all = [
      ...(canCreateNamed() && !onOtherMachine()
        ? [
            {
              value: 'source:new',
              terms: 'new project create empty repository git init',
              icon: <FolderGit2 class={FOLDER_ICON} aria-hidden="true" />,
              title: 'New project',
              description: 'Start a new Git repository from a name',
              run: () => open('new'),
            },
          ]
        : []),
      {
        value: 'source:local',
        terms: 'local folder directory browse',
        icon: <FolderPlus class={FOLDER_ICON} aria-hidden="true" />,
        title: onOtherMachine() ? `Folder on ${props.remoteTitle}` : 'Local folder',
        description: onOtherMachine() ? 'Browse a folder there' : 'Browse a folder on disk',
        run: () => {
          setError('')
          setHighlighted('')
          setMoved(false)
          replaceQuery(INITIAL_BROWSE_QUERY)
        },
      },
      // Each other machine is a source: the project is bound to that machine and a folder there.
      ...(canCreateNamed() && props.onPickMachine && !onOtherMachine()
        ? (props.machines ?? []).map((entry) => ({
            value: `source:machine:${entry.machine}`,
            terms: `machine remote ssh server ${entry.title.toLowerCase()} ${entry.machine.toLowerCase()}`,
            icon: <Server class={ITEM_ICON} aria-hidden="true" />,
            title: `On ${entry.title}`,
            description: entry.connected ? 'Choose a folder there' : 'Offline',
            run: () => props.onPickMachine?.(entry.machine),
          }))
        : []),
      ...(onOtherMachine() ? [] : hostedSources()),
    ]
    if (needle === '') return all
    return all.filter(
      (source) => source.title.toLowerCase().includes(needle) || source.terms.includes(needle)
    )
  })

  const placeholder = () => {
    if (isBrowsing()) return 'Enter project path (e.g. ~/projects/my-app)'
    switch (view()) {
      case 'new':
        return 'Project name'
      case 'github':
        return 'Search your GitHub repositories…'
      case 'gitlab':
        return 'Search your GitLab projects…'
      case 'url':
        return 'https://git.example.com/owner/repo.git'
      default:
        return 'Search sources and folders, or type a path…'
    }
  }

  const status = () => {
    const name = busy()
    if (name) return { role: 'status' as const, text: `Adding ${name}`, busy: true }
    if (error()) return { role: 'alert' as const, text: error(), busy: false }
    return undefined
  }

  /** Why the list has nothing to pick, in words. Work in progress and errors have their own line. */
  const note = (): string | undefined => {
    if (status()) return undefined
    const typed = query().trim()
    if (isBrowsing()) {
      const listing = browseListing()
      return listing?.status === 'failed' ? listing.message : undefined
    }
    const shown = view()
    if (shown === 'sources')
      return typed !== '' &&
        !typedRemote() &&
        sources().length === 0 &&
        matchingFolders().length === 0 &&
        matchingDiscovered().length === 0
        ? `Nothing matches “${typed}”. Type a path like ~/projects/app.`
        : undefined
    if (shown === 'url')
      return typed !== '' && !typedRemote()
        ? 'Paste an https or ssh Git URL from any host, or owner/repo for GitHub.'
        : undefined
    if (!isForgeView(shown)) return undefined
    const found = repositories()
    if (found?.status === 'failed') return found.message
    if (found?.status !== 'ready' || matchingRepositories().length > 0) return undefined
    return typed === ''
      ? `This ${FORGES[shown].name} account has no repositories to clone.`
      : `No repository matches “${typed}”.`
  }

  const highlightedIsBrowseRow = () =>
    moved() && highlighted().startsWith('browse:') && highlighted() !== BROWSE_ADD_VALUE
  const browseHint = () => {
    const selected = highlightedIsBrowseRow() ? highlighted() : BROWSE_ADD_VALUE
    const folder = browse().visibleEntries.find((entry) => `browse:${entry.fullPath}` === selected)
    const enterAction =
      selected === 'browse:up'
        ? 'Enter open parent folder'
        : folder
          ? `Enter add ${folder.name} · Tab open`
          : `Enter add ${query()} · Tab complete`
    return `↑↓ move · ${enterAction} · Esc close`
  }
  const modLabel = () => (isMac() ? '⌘' : 'Ctrl')
  const addShortcutLabel = () => (highlightedIsBrowseRow() ? `${modLabel()} Enter` : 'Enter')

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setMoved(true)
    if (isBrowsing()) {
      // Plain Enter runs the shown Command item. The modifier adds the typed path
      // instead of opening a highlighted directory.
      if (event.key === 'Enter' && highlightedIsBrowseRow() && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        event.stopPropagation()
        void submitBrowsePath()
        return
      }
      // → at the end of the path opens the highlighted folder, as Tab does.
      if (
        event.key === 'ArrowRight' &&
        highlightedIsBrowseRow() &&
        highlighted() !== 'browse:up' &&
        input?.selectionStart === query().length
      ) {
        const entry = browse().visibleEntries.find(
          (candidate) => `browse:${candidate.fullPath}` === highlighted()
        )
        if (entry) {
          event.preventDefault()
          browseTo(entry.name)
          return
        }
      }
      if (event.key === 'Tab' && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        const chosen = moved() ? highlighted() : ''
        if (chosen === 'browse:up') {
          browseUp()
          return
        }
        const highlightedEntry = browse().visibleEntries.find(
          (entry) => `browse:${entry.fullPath}` === chosen
        )
        const next = browser.complete(highlightedEntry)
        if (next !== undefined) {
          setHighlighted('')
          setMoved(false)
          replaceQuery(next)
        }
        return
      }
    }
    if (event.key === 'Backspace' && query() === '' && view() !== 'sources') {
      event.preventDefault()
      back()
    }
  }

  return (
    <CommandDialog
      open
      onOpenChange={(next: boolean) => {
        if (!next && !busy()) props.onClose()
      }}
      label={props.project ? `Add code to ${props.project.name}` : 'Add project'}
      shouldFilter={false}
      vimBindings={false}
      loop
      value={isBrowsing() && (!moved() || !highlighted()) ? BROWSE_ADD_VALUE : highlighted()}
      onValueChange={setHighlighted}
      // The panel stays inside a short window: its list scrolls and the footer keeps its place.
      contentClassName="top-24 flex max-h-3/4 max-w-xl translate-y-0 flex-col"
    >
      <Show when={view() !== 'sources'}>
        <div class="flex shrink-0 items-center gap-1 border-b border-border px-1.5 py-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label="Back to sources"
            onClick={back}
            disabled={Boolean(busy())}
          >
            <ArrowLeft aria-hidden="true" />
            Add project
          </Button>
          <span class="text-xs text-muted-foreground">/</span>
          <span class="text-xs font-medium text-foreground">
            {VIEW_TITLES[view() as Exclude<View, 'sources'>]}
          </span>
        </div>
      </Show>
      <CommandInput
        value={query()}
        onValueChange={(value) => {
          // A path pasted from Finder or a shell replaces what was typed (T3's resolvePastedPath).
          // The input can report a value from its own effect, so the reads are point-in-time.
          setQuery(
            untrack(() => (view() === 'sources' ? resolvePastedPath(query(), value) : value))
          )
          setMoved(false)
          setError('')
        }}
        placeholder={placeholder()}
        aria-label={placeholder()}
        disabled={Boolean(busy())}
        autofocus
        ref={(element: HTMLInputElement) => (input = element)}
        onKeyDown={onKeyDown}
      />
      <CommandList class="max-h-96" aria-label="Add project">
        {/* T3's Directories group: ".." then the folders matching the typed segment. */}
        <Show when={isBrowsing()}>
          {/* Default highlight and plain Enter both name the typed path. */}
          <CommandGroup heading="Add typed folder">
            <PickerItem
              value={BROWSE_ADD_VALUE}
              icon={<FolderPlus class={FOLDER_ICON} aria-hidden="true" />}
              title={`Add folder ${query()}`}
              onSelect={() => void submitBrowsePath()}
            />
          </CommandGroup>
          <CommandGroup heading="Directories">
            <Show when={browsePath().canBrowseUp}>
              <PickerItem
                value="browse:up"
                icon={<CornerLeftUp class={ITEM_ICON} aria-hidden="true" />}
                title=".."
                onSelect={browseUp}
              />
            </Show>
            <For each={browse().visibleEntries}>
              {(entry) => (
                // Picking a folder adds it and closes; the chevron (or Tab) browses inside it.
                <PickerItem
                  value={`browse:${entry.fullPath}`}
                  icon={<FileTypeIcon path={entry.name} folder class={ITEM_ICON} />}
                  title={entry.name}
                  onSelect={() => void addFolder(entry.fullPath)}
                  trailing={
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tabindex={-1}
                      aria-label={`Open ${entry.name}`}
                      tooltip="Open (Tab)"
                      onMouseDown={(event: MouseEvent) => event.preventDefault()}
                      onPointerDown={(event: PointerEvent) => event.stopPropagation()}
                      onClick={(event: MouseEvent) => {
                        event.preventDefault()
                        event.stopPropagation()
                        browseTo(entry.name)
                      }}
                    >
                      <ChevronRight aria-hidden="true" />
                    </ActionButton>
                  }
                />
              )}
            </For>
          </CommandGroup>
        </Show>

        <Show when={view() === 'sources' && !isBrowsing()}>
          <Show when={typedRemote()}>
            {(remote) => (
              <CommandGroup heading="Repository">
                <PickerItem
                  value="remote:typed"
                  icon={<RemoteMark remote={remote()} />}
                  title={projectNameFromRemote(remote())}
                  description={`Clone ${remote().ownerPath}/${remote().repository}`}
                  onSelect={() => void cloneRemote(remote())}
                />
              </CommandGroup>
            )}
          </Show>
          <Show when={sources().length > 0}>
            <CommandGroup heading="Sources">
              <For each={sources()}>
                {(source) => (
                  <PickerItem
                    value={source.value}
                    icon={source.icon}
                    title={source.title}
                    description={source.description}
                    onSelect={source.run}
                  />
                )}
              </For>
            </CommandGroup>
          </Show>
          <Show when={matchingFolders().length > 0}>
            <CommandGroup heading="Recent folders">
              <For each={matchingFolders()}>
                {(folder) => (
                  <PickerItem
                    value={`folder:${folder.id}`}
                    icon={<FileTypeIcon path={folder.canonicalRoot} folder class={ITEM_ICON} />}
                    title={inferProjectTitleFromPath(folder.canonicalRoot) || folder.label}
                    description={displayPath(folder.canonicalRoot)}
                    onSelect={() => void addAuthorizedFolder(folder)}
                  />
                )}
              </For>
            </CommandGroup>
          </Show>
          <Show when={matchingDiscovered().length > 0}>
            <CommandGroup heading="On this computer">
              <For each={matchingDiscovered()}>
                {(folder) => (
                  <PickerItem
                    value={`found:${folder.fullPath}`}
                    icon={<FileTypeIcon path={folder.name} folder class={ITEM_ICON} />}
                    title={folder.name}
                    description={displayPath(folder.fullPath)}
                    onSelect={() => void addFolder(folder.fullPath)}
                  />
                )}
              </For>
            </CommandGroup>
          </Show>
        </Show>

        <Show when={view() === 'new' && query().trim() !== ''}>
          <CommandGroup heading="New project">
            <PickerItem
              value="new:create"
              icon={<Plus class={ITEM_ICON} aria-hidden="true" />}
              title={clampProjectName(query())}
              description="Start a new Git repository in ~/Adea/Projects"
              onSelect={() => void createNewProject(query())}
            />
          </CommandGroup>
        </Show>

        <Show when={isForgeView(view()) && (view() as HostedForge)} keyed>
          {(forge) => {
            const Mark = FORGES[forge].Mark
            return (
              <CommandGroup heading="Repositories">
                <For each={matchingRepositories()}>
                  {(row) => (
                    <PickerItem
                      value={`${forge}:${row.nameWithOwner}`}
                      icon={<Mark class={MARK_ICON} />}
                      title={projectNameFromRepository(row.nameWithOwner)}
                      description={`${row.nameWithOwner} · ${row.visibility}${row.isFork ? ' · fork' : ''}`}
                      onSelect={() => void cloneRepository(row, forge)}
                    />
                  )}
                </For>
              </CommandGroup>
            )
          }}
        </Show>

        <Show when={view() === 'url' && typedRemote()}>
          {(remote) => (
            <CommandGroup heading="Repository">
              <PickerItem
                value="remote:typed"
                icon={<RemoteMark remote={remote()} />}
                title={projectNameFromRemote(remote())}
                description={`Clone ${remote().ownerPath}/${remote().repository}`}
                onSelect={() => void cloneRemote(remote())}
              />
            </CommandGroup>
          )}
        </Show>
      </CommandList>

      {/* Always here, so a screen reader is already listening when a note is written into it. */}
      <div role="status">
        <Show when={note()}>{(text) => <CommandStatus>{text()}</CommandStatus>}</Show>
      </div>
      <Show
        when={status()}
        fallback={
          <>
            <Show when={isBrowsing() && browseListing()?.status === 'loading'}>
              <CommandStatus>
                <Spinner size="sm" label="Loading folders" />
              </CommandStatus>
            </Show>
            <Show when={isForgeView(view())}>
              <Show when={repositories()?.status === 'loading'}>
                <CommandStatus>
                  <Spinner size="sm" label="Loading your repositories" />
                </CommandStatus>
              </Show>
            </Show>
          </>
        }
      >
        {(line) => (
          <Show
            when={!line().busy}
            fallback={
              <CommandStatus>
                <Spinner size="sm" label={line().text} />
              </CommandStatus>
            }
          >
            <CommandStatus role={line().role}>{line().text}</CommandStatus>
          </Show>
        )}
      </Show>
      <div class="flex shrink-0 items-center justify-between gap-2 border-t border-border px-2 py-1.5">
        <CommandHint class="me-auto min-w-0">
          <span class="line-clamp-2 wrap-anywhere">
            {isBrowsing()
              ? browseHint()
              : `↑↓ move · Enter select${view() === 'sources' ? '' : ' · ⌫ back'} · Esc close`}
          </span>
        </CommandHint>
        <Show when={props.pickFolder && view() === 'sources'}>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={picking() || Boolean(busy())}
            onClick={() => void openInFileManager()}
          >
            <FolderOpen aria-hidden="true" />
            {isMac() ? 'Open in Finder' : 'Open folder…'}
          </Button>
        </Show>
        {/* T3's input submit button: adds the folder the typed path names. */}
        <Show when={isBrowsing()}>
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={`Add (${addShortcutLabel()})`}
            title={`Add (${addShortcutLabel()})`}
            disabled={Boolean(busy()) || resolvedBrowseFolder() === undefined}
            onMouseDown={(event: MouseEvent) => event.preventDefault()}
            onClick={() => void submitBrowsePath()}
          >
            <span>Add</span>
            <KbdGroup aria-hidden="true">
              <Show when={highlightedIsBrowseRow()}>
                <Kbd>{modLabel()}</Kbd>
              </Show>
              <Kbd>Enter</Kbd>
            </KbdGroup>
          </Button>
        </Show>
      </div>
    </CommandDialog>
  )
}
