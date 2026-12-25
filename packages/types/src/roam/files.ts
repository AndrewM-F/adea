// The files operations a signed-in person has on the machines of one Roam workspace. Roam decides
// what each person reaches, after it has resolved links; a refusal is an answer, never a fallback.

export type RoamMachineStatus = 'ready' | 'unavailable'

export type RoamMachine = Readonly<{
  machine: string
  name: string
  /** `use` reaches the whole machine; `read` only the workspace's folders and its uploads. */
  access: 'use' | 'read'
  agentsWork: boolean
  status: RoamMachineStatus
}>

export type RoamReach = Readonly<{
  /** Where browsing starts; null when the machine did not say. */
  home: string | null
  access: 'use' | 'read'
  /** The folders a `read` person reaches; empty for `use`. */
  folders: readonly string[]
}>

export type RoamFileKind = 'file' | 'directory' | 'symlink'

export type RoamFileEntry = Readonly<{
  name: string
  path: string
  kind: RoamFileKind
  size: number
  /** Milliseconds since 1970. */
  modified: number
}>

/** Why a folder or file could not be read. */
export type RoamFileFailure = 'not_found' | 'forbidden' | 'unavailable'

export type RoamFolder =
  | Readonly<{ kind: 'reading' }>
  | Readonly<{ kind: 'failed'; why: RoamFileFailure }>
  | Readonly<{ kind: 'read'; total: number; entries: readonly RoamFileEntry[] }>

export type RoamFileContent =
  | Readonly<{ kind: 'text'; text: string; size: number }>
  /** Not text, or more of it than one answer carries. */
  | Readonly<{ kind: 'download'; size: number }>

export type RoamDownloadEvent =
  | Readonly<{ kind: 'start'; size: number; type: string }>
  | Readonly<{ kind: 'data'; offset: number; data: string }>
  /** Only this says that the file is whole. */
  | Readonly<{ kind: 'done'; size: number }>

export type RoamUpload = Readonly<{
  upload: string
  /** Where the file will be. */
  path: string
  /** The most bytes one piece carries. Small enough for any connection unless more was asked for. */
  chunk: number
}>

type At = Readonly<{ workspace?: string; machine: string }>

export interface RoamFilesOps {
  'files.machines': {
    mode: 'watch'
    input: Readonly<{ workspace?: string }>
    event: readonly RoamMachine[]
  }
  'files.reach': { mode: 'watch'; input: At; event: RoamReach }
  'files.list': {
    mode: 'watch'
    input: At &
      Readonly<{
        path: string
        folders?: boolean
        hidden?: boolean
        limit?: number
        /** Reads again what another screen already holds, a failure too. */
        refresh?: boolean
      }>
    event: RoamFolder
  }
  /** What a path names, its links resolved. */
  'files.shown': {
    mode: 'watch'
    input: At & Readonly<{ path: string; refresh?: boolean }>
    event:
      | Readonly<{ kind: 'found'; entry: Omit<RoamFileEntry, 'name'> }>
      | Readonly<{ kind: 'failed'; why: RoamFileFailure }>
  }
  'files.read': { mode: 'call'; input: At & Readonly<{ path: string }>; output: RoamFileContent }
  'files.search': {
    mode: 'call'
    input: At & Readonly<{ folder: string; query: string; only?: 'folders' }>
    output: Readonly<{
      files: readonly Readonly<{ path: string; kind: 'file' | 'directory' }>[]
      partial: boolean
    }>
  }
  'files.download': {
    mode: 'watch'
    input: At & Readonly<{ path: string; max?: number }>
    event: RoamDownloadEvent
  }
  'files.attach': {
    mode: 'call'
    input: At & Readonly<{ name: string; size: number; chunk?: number }>
    output: RoamUpload
  }
  'files.upload': {
    mode: 'call'
    input: At &
      Readonly<{ folder: string; name: string; size: number; replace?: boolean; chunk?: number }>
    output: RoamUpload
  }
  'files.uploadChunk': {
    mode: 'call'
    input: Readonly<{ upload: string; offset: number; data: string }>
    output: Readonly<{ sent: number }>
  }
  /** Asked again while it answers `saving`: a large file can take a while to land. */
  'files.uploadFinish': {
    mode: 'call'
    input: Readonly<{ upload: string }>
    output: Readonly<{ kind: 'saving' }> | Readonly<{ kind: 'saved'; path: string; size: number }>
  }
  'files.uploadCancel': {
    mode: 'call'
    input: Readonly<{ upload: string }>
    output: Readonly<{ cancelled: boolean }>
  }
}

/** Roam's own limit for a file that travels with a message. */
export const ROAM_ATTACHMENT_BYTES_MAX = 25 * 1024 * 1024
/** The most entries one folder listing carries. */
export const ROAM_FOLDER_ENTRIES_MAX = 2_000
