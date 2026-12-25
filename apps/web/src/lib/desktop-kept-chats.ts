import { notifyError } from '@adea-ai/app-ui/lib/notify'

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
