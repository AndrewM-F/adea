import { notifyError } from '@adea-ai/app-ui/lib/notify'

import { invoke } from './desktop-bridge'

/** Where the damaged file is and, when a good copy took its place, when that copy was made. */
type BroughtBack = Readonly<{ kept: string; copyFrom: string }>
type KeptStore = string | BroughtBack
type BroughtBackWhat = 'chats and tasks' | 'projects and sessions'

// Repeated notices are shown at every start and refresh. Keep the readers, constant notices
// and date formatter instead of rebuilding them on each call.
const readKeptStore = (): Promise<KeptStore | null> =>
  invoke<KeptStore | null>('local_agent_kept_store')
const readSpendCapStandIn = (): Promise<string | null> =>
  invoke<string | null>('pi_spend_cap_stand_in')
const readDamagedSettings = (): Promise<readonly string[] | null> =>
  invoke<readonly string[] | null>('desktop_damaged_settings')
const noReadResult = (): null => null

const BROUGHT_BACK_TITLES: ReadonlyMap<string, string> = new Map([
  ['chats and tasks', 'ADEA brought back the chats and tasks saved on this computer.'],
  ['projects and sessions', 'ADEA brought back the projects and sessions saved on this computer.'],
])
const BROUGHT_BACK_KEYS: ReadonlyMap<string, string> = new Map([
  ['chats and tasks', 'brought-back-chats and tasks'],
  ['projects and sessions', 'brought-back-projects and sessions'],
])

const KEPT_CHATS_TITLE = 'ADEA could not read the chats and tasks saved on this computer.'
const SPEND_CAP_TITLE = 'ADEA could not read your spend caps.'
const SPEND_CAP_STAND_IN_NOTICES = {
  last: {
    key: 'spend-cap-stand-in',
    description:
      'The last caps you set still apply. Pick a cap in Settings › Octy to save it again.',
    persistent: true,
  },
  default: {
    key: 'spend-cap-stand-in',
    description: 'No cap applies until you pick one in Settings › Octy.',
    persistent: true,
  },
} as const
const DAMAGED_SETTINGS_TITLE = 'ADEA could not read some settings saved on this computer.'

const LOCAL_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: 'medium',
  timeStyle: 'short',
}
let localDateFormat: Intl.DateTimeFormat | undefined

function formatLocal(value: string): string {
  const date = new Date(value)
  const timestamp = date.getTime()
  if (Number.isNaN(timestamp)) return 'Invalid Date'
  localDateFormat ??= new Intl.DateTimeFormat([], LOCAL_DATE_OPTIONS)
  return localDateFormat.format(timestamp)
}

/** Says that a damaged file on this computer was replaced by its last good copy. */
export function showBroughtBack(what: BroughtBackWhat, { kept, copyFrom }: BroughtBack): void {
  const from = formatLocal(copyFrom)
  const title =
    BROUGHT_BACK_TITLES.get(what) ?? `ADEA brought back the ${what} saved on this computer.`
  const key = BROUGHT_BACK_KEYS.get(what) ?? `brought-back-${what}`
  notifyError(title, {
    key,
    description: `The file was damaged, so ADEA opened its copy from ${from}. Anything newer is missing. The damaged file is kept at ${kept}`,
    persistent: true,
  })
}

/** Says once that this computer's damaged chats file was replaced, and where it was kept. */
export async function showKeptChats(
  read: () => Promise<KeptStore | null> = readKeptStore
): Promise<void> {
  // A shell without the command, or one that cannot open its store, has nothing to say here.
  const kept = await read().catch(noReadResult)
  if (!kept) return
  if (typeof kept !== 'string') return showBroughtBack('chats and tasks', kept)
  notifyError(KEPT_CHATS_TITLE, {
    key: 'kept-chats',
    description: `The file is damaged, so ADEA started a new one. The old file is kept at ${kept}`,
    persistent: true,
  })
}

/** Says at each start that the saved spend caps cannot be read, and which cap applies meanwhile. */
export async function showSpendCapStandIn(
  read: () => Promise<string | null> = readSpendCapStandIn
): Promise<void> {
  // A shell without the command has nothing to say here.
  const standIn = await read().catch(noReadResult)
  if (standIn !== 'last' && standIn !== 'default') return
  notifyError(SPEND_CAP_TITLE, SPEND_CAP_STAND_IN_NOTICES[standIn])
}

/** Says at a start that settings on this computer were damaged, and so are at their defaults. */
export async function showDamagedSettings(
  read: () => Promise<readonly string[] | null> = readDamagedSettings
): Promise<void> {
  // A shell without the command has nothing to say here.
  const files = await read().catch(noReadResult)
  if (!files) return
  const count = files.length
  if (!count) return
  notifyError(DAMAGED_SETTINGS_TITLE, {
    key: 'damaged-settings',
    description:
      count === 1
        ? `They are back to their defaults. The damaged file is ${files[0]}`
        : `They are back to their defaults. The damaged files are ${files.join(', ')}`,
    persistent: true,
  })
}
