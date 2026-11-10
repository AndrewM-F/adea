// `commands.available`: the commands a harness itself advertised for this session (ACP
// `available_commands_update`; Claude Code's `slash_commands` in its stream `init`). Agent view
// offers them as one-click Suggestions. A command is only a name the harness said it accepts as
// `/<name>`; nothing here runs, expands or vouches for it.
import { assertWellFormedUnicode } from './dev-runtime-unicode'
import { usageDataRecord } from './dev-runtime-usage'
import { exactKeys, fail, stringValue } from './dev-runtime-validation-internal'

export const RUNTIME_COMMANDS_MAX = 64
export const RUNTIME_COMMAND_DESCRIPTION_MAX = 256

/** A command name: 1-64 letters, digits, dot, underscore, colon or hyphen, starting with one. */
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

export type RuntimeAvailableCommand = Readonly<{
  name: string
  description?: string
  /** The harness said the command takes free-form input after its name. */
  takesInput?: true
}>

export type RuntimeCommandsAvailablePayload = Readonly<{
  schemaVersion: 1
  /** The whole advertised set; it replaces any earlier one for the generation. */
  commands: readonly RuntimeAvailableCommand[]
}>

export function decodeRuntimeCommandsAvailablePayload(
  value: unknown
): RuntimeCommandsAvailablePayload {
  const path = 'commands'
  const item = usageDataRecord(value, path)
  exactKeys(item, ['schemaVersion', 'commands'], [], path)
  if (item.schemaVersion !== 1) fail(`${path}.schemaVersion`, 'expected 1')
  if (!Array.isArray(item.commands) || item.commands.length > RUNTIME_COMMANDS_MAX)
    fail(`${path}.commands`, `expected at most ${RUNTIME_COMMANDS_MAX} commands`)
  const names = new Set<string>()
  for (const entryValue of item.commands) {
    const entry = usageDataRecord(entryValue, `${path}.commands[]`)
    exactKeys(entry, ['name'], ['description', 'takesInput'], `${path}.commands[]`)
    const name = stringValue(entry.name, `${path}.commands[].name`, 1, 64)
    if (!COMMAND_NAME.test(name)) fail(`${path}.commands[].name`, 'invalid command name')
    if (names.has(name)) fail(`${path}.commands`, 'duplicate command name')
    names.add(name)
    if (entry.description !== undefined) {
      const text = stringValue(
        entry.description,
        `${path}.commands[].description`,
        1,
        RUNTIME_COMMAND_DESCRIPTION_MAX
      )
      assertWellFormedUnicode(text, `${path}.commands[].description`)
      if (Array.from(text).some((character) => character.charCodeAt(0) < 32))
        fail(`${path}.commands[].description`, 'control characters are not allowed')
    }
    if (entry.takesInput !== undefined && entry.takesInput !== true)
      fail(`${path}.commands[].takesInput`, 'expected true when present')
  }
  const payload = structuredClone(value) as RuntimeCommandsAvailablePayload
  payload.commands.forEach(Object.freeze)
  Object.freeze(payload.commands)
  return Object.freeze(payload)
}
