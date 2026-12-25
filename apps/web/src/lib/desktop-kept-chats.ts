import { notifyError } from '@adea-ai/app-ui/lib/notify'

import { invoke } from './desktop-bridge'

/** Where the damaged file is and, when a good copy took its place, when that copy was made. */
type BroughtBack = Readonly<{ kept: string; copyFrom: string }>
type KeptStore = string | BroughtBack

/** Says that a damaged file on this computer was replaced by its last good copy. */
export function showBroughtBack(
  what: 'chats and tasks' | 'projects and sessions',
  { kept, copyFrom }: BroughtBack
): void {
  const from = new Date(copyFrom).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
  notifyError(`ADEA brought back the ${what} saved on this computer.`, {
    key: `brought-back-${what}`,
    description: `The file was damaged, so ADEA opened its copy from ${from}. Anything newer is missing. The damaged file is kept at ${kept}`,
    persistent: true,
  })
}

/** Says once that this computer's damaged chats file was replaced, and where it was kept. */
export async function showKeptChats(
  read: () => Promise<KeptStore | null> = () => invoke<KeptStore | null>('local_agent_kept_store')
): Promise<void> {
  // A shell without the command, or one that cannot open its store, has nothing to say here.
  const kept = await read().catch(() => null)
  if (!kept) return
  if (typeof kept !== 'string') return showBroughtBack('chats and tasks', kept)
  notifyError('ADEA could not read the chats and tasks saved on this computer.', {
    key: 'kept-chats',
    description: `The file is damaged, so ADEA started a new one. The old file is kept at ${kept}`,
    persistent: true,
  })
}

/** Says at each start that the saved spend caps cannot be read, and which cap applies meanwhile. */
export async function showSpendCapStandIn(
  read: () => Promise<string | null> = () => invoke<string | null>('pi_spend_cap_stand_in')
): Promise<void> {
  // A shell without the command has nothing to say here.
  const standIn = await read().catch(() => null)
  if (standIn !== 'last' && standIn !== 'default') return
  notifyError('ADEA could not read your spend caps.', {
    key: 'spend-cap-stand-in',
    description:
      standIn === 'last'
        ? 'The last caps you set still apply. Pick a cap in Settings › Octy to save it again.'
        : 'No cap applies until you pick one in Settings › Octy.',
    persistent: true,
  })
}

/** Says at a start that settings on this computer were damaged, and so are at their defaults. */
export async function showDamagedSettings(
  read: () => Promise<readonly string[] | null> = () =>
    invoke<readonly string[] | null>('desktop_damaged_settings')
): Promise<void> {
  // A shell without the command has nothing to say here.
  const files = await read().catch(() => null)
  if (!files?.length) return
  notifyError('ADEA could not read some settings saved on this computer.', {
    key: 'damaged-settings',
    description:
      files.length === 1
        ? `They are back to their defaults. The damaged file is ${files[0]}`
        : `They are back to their defaults. The damaged files are ${files.join(', ')}`,
    persistent: true,
  })
}
