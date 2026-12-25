// The App Library's installable apps, as the window sees them. The desktop shell owns sources,
// catalogs, downloads and installs (apps/desktop/shell/src/app-packages); the window lists what
// a source offers, shows what an app asks for, and passes on the owner's answer.

/** A permission an app asks for: a fixed name, or `network:<host>`. */
export type AppPackagePermission = string

export type AppPackageSourceStatus =
  | 'ready'
  | 'not_set_up'
  | 'needs_token'
  | 'not_checked'
  | 'unreachable'
  | 'forbidden'
  | 'invalid'

export type AppPackage = Readonly<{
  id: string
  name: string
  publisher: string
  description: string
  kind: 'module' | 'content'
  /** A catalog source's id, or `link` / `local` for a package from a link or a local folder. */
  source: string
  /**
   * True only for an app from a source whose signature checked. Anything else is unverified: the
   * first install from its publisher asks the owner to trust the publisher.
   */
  verified: boolean
  /** Where a link or folder install came from. */
  origin?: string
  /** The catalog's icon for the app (a URL the shell serves), when the catalog has one. */
  icon?: string
  /** `glyph`: a one-colour SVG drawn in the text colour; `image`: a PNG shown as it is. */
  iconKind?: 'glyph' | 'image'
  permissions: readonly AppPackagePermission[]
  /** The newest version this ADEA can install, with its download and unpacked sizes. */
  available?: Readonly<{ version: string; bytes: number; unpackedBytes: number }>
  installed?: Readonly<{ version: string; grants: readonly AppPackagePermission[] }>
  /** What the installed version asked for. Absent from older shells. */
  installedPermissions?: readonly AppPackagePermission[]
  /** For an installed downloaded app: whether the owner gave it Full access. */
  fullAccess?: boolean
  /**
   * `page`: runs in ADEA's window (ADEA's and the owner's own apps, or Full access); `frame`: in a
   * sandbox. Absent from older shells.
   */
  runtime?: 'page' | 'frame'
  /**
   * False when the install dialog asks the owner to trust the publisher; installing records it.
   * Absent: trusted.
   */
  publisherTrusted?: boolean
  updateAvailable: boolean
  /** The installed files changed or are missing, so the app doesn't load. */
  damaged?: boolean
  /** Set while an install or update downloads. */
  progress?: Readonly<{ bytes: number; total: number }>
}>

export type AppPackagesState = Readonly<{
  sources: readonly Readonly<{
    id: string
    name: string
    kind: string
    status: AppPackageSourceStatus
    needsToken: boolean
  }>[]
  apps: readonly AppPackage[]
  /** The organization's app policy, when one is installed. Absent from older shells. */
  policy?: Readonly<{ managed: boolean; fullAccess: boolean; invalid?: true }>
  /** Safe mode: every app but ADEA's own is off. `forced` when ADEA started with it. */
  safeMode?: Readonly<{ on: boolean; forced: boolean }>
  /**
   * Windows: whether downloaded apps' helpers run in the sandbox (`ready`) or wait for its one-time
   * setup (`needs-setup`). Absent elsewhere.
   */
  windowsSandbox?: 'ready' | 'needs-setup' | 'unavailable'
  /** Apps a catalog revoked and this machine removed (their data kept), with the reason. */
  revoked: readonly Readonly<{
    id: string
    /** Absent from older shells. */
    name?: string
    reason: string
    removedByAdea?: true
    /** The App Library has said so before. */
    seen?: true
  }>[]
  /** Folders in `~/.adea/apps` that didn't install, and why. Absent from older shells. */
  personalSkipped?: readonly Readonly<{ folder: string; reason: string; detail?: string }>[]
}>

/** A package from a link or a folder, staged by the shell until the owner installs or cancels. */
export type AppPackagePreview = Readonly<{ token: string; app: AppPackage }>

/** What a pasted link was: a catalog (now a source) or one package (staged for consent). */
export type AppPackageLinkResult =
  | Readonly<{ kind: 'source'; state: AppPackagesState }>
  | Readonly<{ kind: 'package'; preview: AppPackagePreview }>

/** An installed app that hasn't registered since the window opened. */
export type StartingApp = Readonly<{ name?: string; failed?: boolean }>

/** An installed app's module, ready for the window to import. */
export type LoadableAppPackage = Readonly<{
  id: string
  version: string
  name: string
  sdk: number
  url: string
  /** The app's stylesheet (`app/main.css`), linked while the app is loaded. */
  css?: string
  /** Where the app's own package files are served, ending in `/`. */
  base: string
  grants: readonly AppPackagePermission[]
  /**
   * Settings the manifest declares, in `@adea-ai/app-sdk`'s `AppSettingField` shape (the shell
   * checked each one); used when the app's definition lists none.
   */
  settings?: readonly Readonly<Record<string, unknown>>[]
  /**
   * `page`: the module runs in this window (Adea's apps and the owner's own). `frame`: each view
   * runs in a sandboxed frame (Community, third-party and linked apps). Absent from older shells.
   */
  runtime?: 'page' | 'frame'
  /** The frame document a framed app's views load. */
  frame?: string
  /** The package's icon file, when it has one. */
  icon?: string
  /** Optional monochrome SVG icon used on the siderail. */
  railIcon?: string
  /** Installed, and no window has turned it on in its rail yet. */
  justInstalled?: boolean
}>

/**
 * The App Library's link to the desktop shell's app packages. `refresh` reads the sources'
 * catalogs (only when the Library opens or the owner asks); `state` never touches the network.
 * Every action resolves with the new state; a refusal rejects with its code as the message.
 */
export type AppPackagesLibraryService = Readonly<{
  state(): Promise<AppPackagesState>
  refresh(): Promise<AppPackagesState>
  install(
    source: string,
    id: string,
    grants: readonly AppPackagePermission[]
  ): Promise<AppPackagesState>
  /** `grants`: what the new version asks for that the owner allowed in the update dialog. */
  update(id: string, grants?: readonly AppPackagePermission[]): Promise<AppPackagesState>
  /**
   * Cancels an app's running install or update (its call fails with `cancelled`), or without an id
   * the package link being read. Absent from older shells.
   */
  cancel?(id?: string): Promise<void>
  /** Changes what an installed app may do, within what it asked for. Absent from older shells. */
  setGrants?(id: string, grants: readonly AppPackagePermission[]): Promise<AppPackagesState>
  /**
   * Switches a downloaded app's Full access (it then runs in ADEA's window, its background
   * process without the sandbox) once `load` ran. Absent where the shell has no switch.
   */
  setFullAccess?(id: string, on: boolean): Promise<AppPackagesState>
  /**
   * Turns safe mode on or off; `session` keeps it on only until ADEA quits (Shift held at start).
   * Absent where the shell has no safe mode.
   */
  setSafeMode?(on: boolean, session?: boolean): Promise<AppPackagesState>
  /**
   * Windows: sets up the sandbox downloaded apps' helpers run in (one admin prompt). Absent where
   * the shell has no such setup.
   */
  setUpWindowsSandbox?(): Promise<AppPackagesState>
  /** A catalog or package link the owner pasted. */
  addLink(url: string): Promise<AppPackageLinkResult>
  /** Drops a link still being read, so its catalog isn't added. Absent from older shells. */
  cancelLink?(url: string): Promise<void>
  /**
   * Drops a catalog the owner added; refused (`source_in_use`) while an app from it is installed.
   * Absent from older shells.
   */
  removeSource?(id: string): Promise<AppPackagesState>
  /** The library showed which apps a catalog removed, so it doesn't again. */
  removalsSeen?(): Promise<AppPackagesState>
  /**
   * Opens the desktop's folder picker and stages the picked folder (the owner's own app); resolves
   * undefined when nothing was picked. Absent where there is no folder picker.
   */
  stageFolder?(): Promise<AppPackagePreview | undefined>
  /**
   * Opens the folder picker and saves one of the owner's own apps there as a package archive and
   * its SHA-256 file, to share; resolves undefined when nothing was picked.
   */
  exportApp?(id: string): Promise<AppPackageExport | undefined>
  installStaged(token: string, grants: readonly AppPackagePermission[]): Promise<AppPackagesState>
  discardStaged(token: string): Promise<AppPackagesState>
  uninstall(id: string, keepData: boolean): Promise<AppPackagesState>
  /**
   * Loads installed apps into this window (registered as installed apps); resolves with the ids
   * that are now registered. Called after an install or update, and once at start. With an `id` it
   * waits for that app only, so another one that never answers holds nothing up.
   */
  load(id?: string): Promise<readonly string[]>
  /**
   * An app this window's first `load` hasn't registered: on its way (its name unknown until the
   * shell has listed the apps), or failed. Undefined once it loaded, and for an app that isn't
   * installed.
   */
  startingApp?(id: string): StartingApp | undefined
  /**
   * Calls `listener` after apps changed without an action here (a personal app's folder); returns
   * the stop. Absent where nothing else changes them.
   */
  onChanged?(listener: () => void): () => void
  /** Apps the last `load` found just installed: the rail turns them on, whoever installed them. */
  justInstalled?(): readonly string[]
  /** Removes an uninstalled app from this window. */
  unload(id: string): void
  /** The permissions the owner granted a loaded app, or undefined for an app that isn't one. */
  grants(id: string): readonly AppPackagePermission[] | undefined
  /** The URL of a loaded app's own package file, or undefined for an app that isn't loaded. */
  assetUrl(id: string, path: string): string | undefined
  /** Starts (or returns) a loaded app's sidecar; `project` is a root bookmark id. */
  startSidecar(id: string, project?: string): Promise<AppPackageSidecarState>
  /** Stops a loaded app's sidecar and starts a fresh one (new settings and secrets). */
  restartSidecar(id: string, project?: string): Promise<AppPackageSidecarState>
  /**
   * Tells the shell an installed app was turned on or off in the rail: off stops its sidecars and
   * keeps its MCP server from agents.
   */
  setEnabled(id: string, enabled: boolean): Promise<void>
  /** A Dev Runtime project as installed apps see it, or undefined when it has no local folder. */
  project(projectId: string): Promise<AppPackageProject | undefined>
  /** A loaded app's own key-value store (`host.storage`), kept by the desktop. */
  storage(id: string): AppPackageStorage
  /** A loaded app's `secret` settings (`host.secrets`), kept in the OS credential store. */
  secrets(id: string): AppPackageSecrets
  /** A loaded app's settings values, kept by the desktop beside its storage. */
  settings(id: string): Readonly<{
    read(): Promise<Readonly<Record<string, unknown>> | undefined>
    write(values: Readonly<Record<string, unknown>>): Promise<void>
  }>
}>

/** As `@adea-ai/app-sdk`'s `AppStorage`. */
export type AppPackageStorage = Readonly<{
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}>

/** As `@adea-ai/app-sdk`'s `AppSecrets`: write-only, the window never reads a value back. */
export type AppPackageSecrets = Readonly<{
  keys(): Promise<readonly string[]>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}>

/** As `@adea-ai/app-sdk`'s `AppProject`: `id` is the root bookmark id a project sidecar takes. */
export type AppPackageProject = Readonly<{ id: string; root: string; name: string }>

/** A sidecar's state, as `@adea-ai/app-sdk`'s `AppSidecarState`. */
export type AppPackageSidecarState =
  | Readonly<{ status: 'starting' }>
  | Readonly<{ status: 'running'; info: Readonly<Record<string, unknown>> }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'unavailable' }>

/** Why a personal app's folder didn't install, for "Personal app skipped". */
export function personalSkipCopy(skip: Readonly<{ reason: string; detail?: string }>): string {
  switch (skip.reason) {
    case 'manifest_invalid':
      return skip.detail?.startsWith('missing ')
        ? `${skip.detail.slice('missing '.length)} is missing`
        : `adea-app.json needs a valid ${skip.detail ?? 'manifest'}`
    case 'folder_invalid':
      return skip.detail === 'no adea-app.json'
        ? "adea-app.json isn't valid JSON"
        : skip.detail === 'too_large'
          ? 'the folder is too large'
          : "ADEA couldn't read the folder"
    case 'id_taken':
      return 'an installed app has the same id'
    case 'adea_too_old':
      return 'it needs a newer ADEA'
    case 'policy':
      return "your organization doesn't allow it"
    case 'revoked':
      return 'ADEA withdrew this app'
    case 'disk_full':
      return 'the disk is full'
    default:
      return "it couldn't be installed"
  }
}

const PERMISSION_COPY: Readonly<Record<string, string>> = {
  'project-files': 'Read and change files in the open project',
  'mcp-server': 'Offer tools to your agents',
  'harness-launch': 'Start agent sessions in the open project',
  notifications: 'Show notifications',
  'clipboard-write': 'Copy to the clipboard',
  'clipboard-read': 'Read the clipboard',
  unsandboxed: 'Run its background process outside the sandbox',
}

/**
 * `config:<name>`: what the grant opens to the app's background process, as the shell applies it
 * (`SIDECAR_CONFIG_GRANTS`): some tools' folders it may also write, and `ssh-config` is the host
 * list only, never a key.
 */
const CONFIG_COPY: Readonly<Record<string, string>> = {
  aws: 'Use and change your AWS settings and sign-in',
  azure: 'Use and change your Azure settings and sign-in',
  kube: 'Use and change your Kubernetes settings and sign-in',
  docker: 'Use your Docker settings and sign-in',
  android: 'Use and change your Android settings and sign-in',
  gh: 'Use your GitHub CLI settings and sign-in',
  'ssh-config': 'Read your list of SSH hosts, not your keys',
}

/** `socket:<name>`: the local service the app's background process may talk to. */
const SOCKET_COPY: Readonly<Record<string, string>> = {
  docker: 'Docker',
  tailscale: 'Tailscale',
}

/** How downloaded apps run, for the heading over many of them; each dialog says it for its app. */
export const APP_PACKAGE_SANDBOX_COPY =
  'Each one runs in a sandbox, unless its install dialog says otherwise.'

/** Grants the Windows sandbox account can't serve yet: such a background process runs without it. */
const WINDOWS_UNSANDBOXED = /^(?:project-files$|network:direct$|config:|socket:)/

/**
 * How one app runs with these permissions, in the install, update and access dialogs. The views of
 * a downloaded app are always sandboxed; its background process is not with `unsandboxed`, and on
 * Windows not until the sandbox is set up. Undefined where there is nothing to say: Adea's own
 * apps, and an older shell that doesn't report how the app runs.
 */
export function appPackageSandboxCopy(
  app: Pick<AppPackage, 'runtime' | 'verified'>,
  permissions: readonly AppPackagePermission[],
  windowsSandbox?: AppPackagesState['windowsSandbox']
): string | undefined {
  if (app.runtime === 'page')
    return app.verified
      ? undefined
      : "It runs inside ADEA with your access, not in a sandbox. Its permissions don't limit it."
  if (app.runtime !== 'frame') return undefined
  const outside = 'it can read and change your files, run commands and use the network.'
  if (
    permissions.includes('unsandboxed') ||
    (windowsSandbox === 'ready' &&
      permissions.some((permission) => WINDOWS_UNSANDBOXED.test(permission)))
  )
    return `Its views run in a sandbox, but its background process doesn't: ${outside}`
  if (windowsSandbox === 'needs-setup')
    return `Its views run in a sandbox. Until you set up the Windows sandbox, a background process runs outside it: ${outside}`
  if (windowsSandbox === 'unavailable')
    return `Its views run in a sandbox. A background process runs outside it on this computer: ${outside}`
  return "It runs in a sandbox. It can only do what you allow, and read files that aren't keys or sign-ins."
}

/** What Full access means: the app runs like ADEA's own, with everything the owner can reach. */
export const APP_PACKAGE_FULL_ACCESS_COPY =
  'With Full access it runs inside ADEA with your access: it can read your files, run commands, use your sign-ins and change how ADEA works. Its permissions no longer limit it.'

/**
 * The badge an installed app's App Library tile carries, from the source it came from: none for
 * a verified app from an official source.
 */
export function appPackageBadge(
  app: Pick<AppPackage, 'source' | 'verified'>,
  sources: AppPackagesState['sources']
): string | undefined {
  const kind = sources.find((source) => source.id === app.source)?.kind
  if (kind === 'community') return 'Community'
  if (kind === 'third-party') return 'Third-party'
  return app.verified ? undefined : 'Unverified'
}

/**
 * What an available update asks for that the installed version didn't, which the owner allows
 * before it applies. Empty when the shell doesn't say what the installed version asked for.
 */
export function appPackageNewPermissions(
  app: Pick<AppPackage, 'permissions' | 'installedPermissions' | 'updateAvailable'>
): readonly AppPackagePermission[] {
  const before = app.installedPermissions
  if (!app.updateAvailable || !before) return []
  return app.permissions.filter((permission) => !before.includes(permission))
}

/** Plain copy for one permission. */
export function appPermissionCopy(permission: AppPackagePermission): string {
  if (permission === 'network:*') return 'Connect to any site, your local network and this computer'
  if (permission === 'network:direct')
    return 'Connect directly to any address, including this network and cloud metadata'
  if (permission.startsWith('network:')) return `Connect to ${permission.slice('network:'.length)}`
  if (permission.startsWith('loopback:'))
    return `Connect to port ${permission.slice('loopback:'.length)} on this computer`
  if (permission.startsWith('config:')) {
    const name = permission.slice('config:'.length)
    return CONFIG_COPY[name] ?? `Use your ${name} settings and sign-in`
  }
  if (permission.startsWith('socket:')) {
    const name = permission.slice('socket:'.length)
    return `Control ${SOCKET_COPY[name] ?? name} on this computer`
  }
  return PERMISSION_COPY[permission] ?? permission
}

/** A package archive the shell wrote for sharing. */
export type AppPackageExport = Readonly<{ archive: string; sha256: string; bytes: number }>

/** Whether an installed app can be shared: the owner's own (exported) or one from an https link. */
export function appPackageShareable(
  app: Readonly<{ source: string; origin?: string; installed?: unknown }>
): 'export' | 'link' | undefined {
  if (!app.installed) return undefined
  if (app.source === 'local') return 'export'
  if (app.source === 'link' && app.origin?.startsWith('https://')) return 'link'
  return undefined
}

/** Plain copy for a refusal from the shell. */
export function appPackageFailureCopy(code: string): string {
  switch (code) {
    case 'app_not_available':
      return "This app isn't available for this version of ADEA."
    case 'already_installed':
      return 'An app with this id is already installed.'
    case 'app_revoked':
      return 'ADEA has blocked this app. Nothing was installed.'
    case 'link_invalid':
      return 'Use an https link to a catalog (.json) or an app package (.tar.gz).'
    case 'folder_invalid':
      return "That folder isn't an ADEA app. It needs an adea-app.json."
    case 'chooser_missing':
      return 'No file chooser found. Install zenity to choose a folder.'
    case 'staged_expired':
      return 'This took too long. Add the app again.'
    case 'not_installed':
      return "This app isn't installed."
    case 'busy':
      return 'Another install is running. Try again in a moment.'
    case 'unreachable':
    case 'http_error':
    case 'not_found':
    case 'redirect_loop':
    case 'download_failed':
      return "The app source couldn't be reached. Try again."
    case 'download_stalled':
      return 'The download stopped. Try again.'
    case 'forbidden':
      return 'The app source refused the request. Check its token.'
    case 'catalog_unreadable':
      return "That link isn't an ADEA app catalog. Nothing was added."
    case 'catalog_invalid':
    case 'wrong_source':
    case 'untrusted_key':
    case 'signature_invalid':
    case 'not_yet_valid':
    case 'expired':
    case 'rolled_back':
      return "The app list didn't match its signature. Nothing was installed."
    case 'author_changed':
      return 'This release comes from a different app repository.'
    case 'archive_mismatch':
    case 'manifest_mismatch':
      return "The download didn't match the app list. Nothing was installed."
    case 'archive_invalid':
    case 'manifest_invalid':
      return "This isn't a valid ADEA app package. Nothing was installed."
    case 'too_large':
      return 'This app is larger than ADEA allows. Nothing was installed.'
    case 'disk_full':
      return 'Your disk is full. Free some space and try again.'
    case 'blocked_by_policy':
      return "Your organization doesn't allow this app."
    case 'export_not_own':
      return 'Only apps you added from a folder can be saved to share.'
    case 'export_failed':
      return "ADEA couldn't save the package there. Pick another folder."
    case 'source_in_use':
      return 'Uninstall the apps from this catalog first, then remove it.'
    case 'safe_mode_forced':
      return 'ADEA was started in safe mode. Restart it normally to turn safe mode off.'
    default:
      return "That didn't work. Nothing changed. Try again."
  }
}

/** Why an app's secret (an API key) couldn't be saved or read, for the toast that says so. */
export function appSecretFailureCopy(code: string): string {
  switch (code) {
    case 'secret_store_unavailable':
      return "This computer's password store didn't answer. Unlock it and try again."
    case 'secret_value_too_large':
      return 'That value is too long.'
    default:
      return code
  }
}

/** `1.2 MB` style sizes. */
export function formatAppSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
