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
  source: string
  permissions: readonly AppPackagePermission[]
  /** The newest version this ADEA can install, with its download and unpacked sizes. */
  available?: Readonly<{ version: string; bytes: number; unpackedBytes: number }>
  installed?: Readonly<{ version: string; grants: readonly AppPackagePermission[] }>
  updateAvailable: boolean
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
  /** Apps a catalog revoked and this machine removed (their data kept), with the reason. */
  revoked: readonly Readonly<{ id: string; reason: string }>[]
}>

/** An installed app's module, ready for the window to import. */
export type LoadableAppPackage = Readonly<{
  id: string
  version: string
  name: string
  sdk: number
  url: string
  grants: readonly AppPackagePermission[]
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
  update(id: string): Promise<AppPackagesState>
  uninstall(id: string, keepData: boolean): Promise<AppPackagesState>
  /**
   * Loads installed apps into this window (registered as installed apps); resolves with the ids
   * that are now registered. Called after an install or update, and once at start.
   */
  load(): Promise<readonly string[]>
  /** Removes an uninstalled app from this window. */
  unload(id: string): void
  /** The permissions the owner granted a loaded app, or undefined for an app that isn't one. */
  grants(id: string): readonly AppPackagePermission[] | undefined
  /** Starts (or returns) a loaded app's sidecar; `project` is a root bookmark id. */
  startSidecar(id: string, project?: string): Promise<AppPackageSidecarState>
  /** A Dev Runtime project as installed apps see it, or undefined when it has no local folder. */
  project(projectId: string): Promise<AppPackageProject | undefined>
}>

/** As `@adea-ai/app-sdk`'s `AppProject`: `id` is the root bookmark id a project sidecar takes. */
export type AppPackageProject = Readonly<{ id: string; root: string; name: string }>

/** A sidecar's state, as `@adea-ai/app-sdk`'s `AppSidecarState`. */
export type AppPackageSidecarState =
  | Readonly<{ status: 'starting' }>
  | Readonly<{ status: 'running'; info: Readonly<Record<string, unknown>> }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'unavailable' }>

const PERMISSION_COPY: Readonly<Record<string, string>> = {
  'project-files': 'Read and change files in the open project',
  'mcp-server': 'Offer tools to your agents',
  'harness-launch': 'Start agent sessions in the open project',
  notifications: 'Show notifications',
  'clipboard-write': 'Copy to the clipboard',
}

/** Plain copy for one permission. */
export function appPermissionCopy(permission: AppPackagePermission): string {
  if (permission.startsWith('network:')) return `Connect to ${permission.slice('network:'.length)}`
  return PERMISSION_COPY[permission] ?? permission
}

/** Plain copy for a refusal from the shell. */
export function appPackageFailureCopy(code: string): string {
  switch (code) {
    case 'app_not_available':
      return "This app isn't available for this version of ADEA."
    case 'already_installed':
      return 'This app is already installed.'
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
    case 'forbidden':
      return 'The app source refused the request. Check its token.'
    case 'catalog_invalid':
    case 'wrong_source':
    case 'untrusted_key':
    case 'signature_invalid':
    case 'not_yet_valid':
    case 'expired':
    case 'rolled_back':
      return "The app list didn't match its signature. Nothing was installed."
    case 'archive_mismatch':
    case 'archive_invalid':
    case 'manifest_invalid':
    case 'manifest_mismatch':
      return "The download didn't match the signed app list. Nothing was installed."
    case 'too_large':
      return 'This app is larger than ADEA allows. Nothing was installed.'
    default:
      return "That didn't work. Nothing changed. Try again."
  }
}

/** `1.2 MB` style sizes. */
export function formatAppSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
