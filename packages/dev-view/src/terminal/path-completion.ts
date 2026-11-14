// Ask the host for the files and folders that complete a path word in a
// terminal's input. The host lists from the shell's own verified working
// directory; a refused or failed request completes nothing.
import type { DevCommand, DevReply, Scope, TerminalRecord } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_terminal_pathComplete } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'

export type PathCompletionItem = Readonly<{ value: string; directory: boolean }>

export async function completeTerminalPath(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  terminal: Pick<TerminalRecord, 'id' | 'generation'>
  prefix: string
}): Promise<readonly PathCompletionItem[]> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_terminal_pathComplete, {
        scope: options.scope,
        resource: {
          kind: 'terminal',
          id: options.terminal.id,
          generation: options.terminal.generation,
        },
        body: {
          terminalId: options.terminal.id,
          expectedGeneration: options.terminal.generation,
          prefix: options.prefix.slice(0, 1024),
          limit: 50,
        },
      })
    )
    if (!reply.ok) return []
    const page = reply.value as { items?: readonly PathCompletionItem[] }
    return Array.isArray(page.items) ? page.items : []
  } catch {
    return []
  }
}
