import { createCurrentSignal } from '../current-signal'

/**
 * Whether the sidebar's Files section is open, and which of Files / Source control it shows. It
 * is kept per device, not per session, so switching sessions never hides it. It starts open on
 * Files; the toolbar's Files control closes and reopens it.
 */
export type FilesSectionPane = 'files' | 'source_control'
export type FilesSectionState = { open: boolean; pane: FilesSectionPane }

export const FILES_SECTION_STORAGE_KEY = 'adea.dev-sidebar.files.v2'
/** v1 started closed; a device that saved it keeps its pane and opens once on the new default. */
export const LEGACY_FILES_SECTION_STORAGE_KEY = 'adea.dev-sidebar.files.v1'
export const FILES_SECTION_DEFAULT: FilesSectionState = { open: true, pane: 'files' }

type SectionStorage = Pick<Storage, 'getItem' | 'setItem'>

function storage(): SectionStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function readFilesSection(from: SectionStorage | undefined = storage()): FilesSectionState {
  try {
    const current = from?.getItem(FILES_SECTION_STORAGE_KEY) ?? null
    const legacy =
      current === null ? (from?.getItem(LEGACY_FILES_SECTION_STORAGE_KEY) ?? null) : null
    const saved = JSON.parse(current ?? legacy ?? 'null') as unknown
    if (!saved || typeof saved !== 'object') return FILES_SECTION_DEFAULT
    const { open, pane } = saved as Partial<FilesSectionState>
    return {
      open: current !== null && typeof open === 'boolean' ? open : FILES_SECTION_DEFAULT.open,
      pane: pane === 'source_control' ? 'source_control' : 'files',
    }
  } catch {
    return FILES_SECTION_DEFAULT
  }
}

const [filesSectionState, setFilesSectionState] = createCurrentSignal(readFilesSection())

export const filesSection = filesSectionState

export function setFilesSection(change: Partial<FilesSectionState>): void {
  const next = { ...filesSectionState(), ...change }
  setFilesSectionState(next)
  try {
    storage()?.setItem(FILES_SECTION_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Blocked or full storage: the section holds for this page load.
  }
}

/** What decides the folder the Files section (and Source control) shows. */
export type FilesSectionRootInput = Readonly<{
  /** The checkout of a project row the person just clicked, while that click stands. */
  browsedCheckoutId?: string | undefined
  /** Whether a session is selected; its worktree, when known, is then the only answer. */
  sessionSelected?: boolean
  /** The selected session's own worktree, when one is selected and its worktree is known. */
  sessionWorktreeId?: string | undefined
  /** The selected project's main checkout. */
  projectCheckoutId?: string | undefined
}>

/**
 * The worktree Files and Source control show. A project is a folder, so a clicked project row
 * shows its checkout at once, whatever is selected; else the selected session's worktree; else,
 * with no session selected, the selected project's checkout, so Files never falls back to
 * whichever worktree on the node is ready first (another project's). A selected session whose
 * worktree is not known shows nothing yet: its tools run in its own context only, never in the
 * project's checkout (adea#338).
 */
export function filesSectionWorktreeId(input: FilesSectionRootInput): string | undefined {
  if (input.browsedCheckoutId !== undefined) return input.browsedCheckoutId
  if (input.sessionSelected) return input.sessionWorktreeId
  return input.sessionWorktreeId ?? input.projectCheckoutId
}
