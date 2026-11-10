// The commands the harness itself advertised for the conversation on screen, offered as
// Suggestions (#14, AI Elements "Suggestion").
//
// Only an authoritative `commands.available` event the wire gate accepts counts, and only one of
// the generation on screen. The newest report is the whole set: it replaces earlier ones, and an
// empty report means none are offered. A chip sends exactly `/<name>`, so a command the harness
// says takes input is left out: one click could never complete it.
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  decodeRuntimeCommandsAvailablePayload,
  decodeRuntimeEvent,
  type RuntimeAvailableCommand,
} from '@adea-ai/types/dev-runtime-wire'

export type ChatCommandSuggestion = Readonly<{ text: string; description?: string }>

export function latestCommandSuggestions(
  events: readonly RuntimeEvent[],
  generation: number
): readonly ChatCommandSuggestion[] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.kind !== 'commands.available' || event.generation !== generation) continue
    let commands: readonly RuntimeAvailableCommand[]
    try {
      decodeRuntimeEvent(event, { source: event.source })
      commands = decodeRuntimeCommandsAvailablePayload(event.payload).commands
    } catch {
      // Not a report the gate admits: an earlier one may still stand.
      continue
    }
    return commands
      .filter((command) => command.takesInput !== true)
      .map((command) => ({
        text: `/${command.name}`,
        ...(command.description ? { description: command.description } : {}),
      }))
  }
  return []
}
