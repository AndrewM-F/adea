import { notifyError } from '@adea-ai/app-ui/lib/notify'

import { OCTY_DEFAULT_SPEND_CAP_USD } from '@adea-ai/types/octy-spend-cap'

import { invoke } from './desktop-bridge'

/** Says once that this computer's damaged chats file was replaced, and where it was kept. */
export async function showKeptChats(
  read: () => Promise<string | null> = () => invoke<string | null>('local_agent_kept_store')
): Promise<void> {
  // A shell without the command, or one that cannot open its store, has nothing to say here.
  const kept = await read().catch(() => null)
  if (!kept) return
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
        : `A cap of $${OCTY_DEFAULT_SPEND_CAP_USD} applies until you pick one in Settings › Octy.`,
    persistent: true,
  })
}
