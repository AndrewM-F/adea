/**
 * A short text Adea stores sealed in the column that would otherwise hold it readable: a
 * conversation's title, a task's title, objective and checks, an artifact's name and details. The
 * text is sealed on the person's device under the workspace content key, as message bodies are
 * (`SealedMessageBody`), and written as one string:
 *
 *     adea-sealed:1:<field>:<record id>:<content key version>:<nonce>:<ciphertext>
 *
 * The seal is bound to the workspace, the record and the field, so a string moved to another record
 * or field does not open. Adea checks the shape and that binding, and never holds a key.
 */
export const SEALED_TEXT_PREFIX = 'adea-sealed:1:'

/** Asks Adea for sealed texts as they are stored. A client that does not ask reads placeholders. */
export const SEALED_TEXT_ACCEPT = 'application/json;adea-sealed-text=1'

/** What a reader that cannot open a sealed text is shown. A task's check is bound to its task. */
export const SEALED_TEXT_PLACEHOLDERS = {
  'channel-title': 'Private conversation',
  'task-title': 'Private task',
  'task-objective': 'Private objective',
  'task-follow-up': 'Private check',
  'artifact-name': 'Private file',
  'artifact-details': '',
} as const

export type SealedTextField = keyof typeof SEALED_TEXT_PLACEHOLDERS

export type SealedText = Readonly<{
  field: SealedTextField
  recordId: string
  ckv: number
  nonce: string
  ciphertext: string
}>

/** A stored text that says it is sealed. */
export type SealedTextString = `${typeof SEALED_TEXT_PREFIX}${string}`

const SHAPE =
  /^adea-sealed:1:([a-z-]{1,32}):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([1-9]\d{0,9}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]+)$/

/** Whether a stored text says it is sealed. It may still be malformed; see `parseSealedText`. */
export function isSealedText(value: unknown): value is SealedTextString {
  return typeof value === 'string' && value.startsWith(SEALED_TEXT_PREFIX)
}

export function formatSealedText(seal: SealedText): string {
  return `${SEALED_TEXT_PREFIX}${seal.field}:${seal.recordId}:${seal.ckv}:${seal.nonce}:${seal.ciphertext}`
}

export function parseSealedText(value: string): SealedText | undefined {
  const match = SHAPE.exec(value)
  if (!match || !Object.hasOwn(SEALED_TEXT_PLACEHOLDERS, match[1]!)) return undefined
  return {
    field: match[1] as SealedTextField,
    recordId: match[2]!,
    ckv: Number(match[3]),
    nonce: match[4]!,
    ciphertext: match[5]!,
  }
}

/**
 * The longest ciphertext a text of `characters` UTF-16 units can seal to: three UTF-8 bytes a unit
 * at most and the 16-byte tag, in base64url.
 */
const sealedLength = (characters: number) => Math.ceil(((characters * 3 + 16) * 4) / 3)

/**
 * Whether Adea may store a text in a field: readable within its limit, or sealed for exactly this
 * record and field. A readable text that only looks sealed is refused, so no reader mistakes one.
 */
export function storableText(
  value: unknown,
  limit: number,
  binding: Readonly<{ field: SealedTextField; recordId: string | undefined }>
): value is string {
  if (typeof value !== 'string') return false
  if (!isSealedText(value)) return value.trim().length > 0 && value.length <= limit
  const seal = parseSealedText(value)
  return (
    seal !== undefined &&
    seal.field === binding.field &&
    seal.recordId === binding.recordId?.toLowerCase() &&
    seal.ciphertext.length <= sealedLength(limit)
  )
}

const SEALED_IN_JSON = /adea-sealed:1:([a-z-]{1,32}):[A-Za-z0-9:_-]*/g

/** A JSON answer for a reader that does not know sealed texts: each one becomes its placeholder. */
export function withSealedTextPlaceholders(json: string): string {
  return json.includes(SEALED_TEXT_PREFIX)
    ? json.replace(SEALED_IN_JSON, (_sealed, field: string) =>
        Object.hasOwn(SEALED_TEXT_PLACEHOLDERS, field)
          ? SEALED_TEXT_PLACEHOLDERS[field as SealedTextField]
          : 'Private'
      )
    : json
}

/** Where an answer may carry each field, so a text sealed for one is never shown as another. */
const FIELDS_OF_KEY: Readonly<Record<string, readonly SealedTextField[]>> = {
  title: ['channel-title', 'task-title', 'task-follow-up'],
  objective: ['task-objective'],
  filename: ['artifact-name'],
  details: ['artifact-details'],
  // A search result names its record in `label` and says more in `secondary`.
  label: ['channel-title', 'task-title', 'artifact-name'],
  secondary: ['task-objective'],
}

/** Fields held by an object inside their record rather than by the record itself. */
const NESTED: ReadonlySet<SealedTextField> = new Set(['task-follow-up', 'artifact-details'])

/** One sealed text found in an answer, and the object that holds it. */
type Held = Readonly<{ key: string; text: string; owner: Record<string, unknown> }>

/** The records an object may hold a sealed text of. One without an id names the record it is about. */
function recordIds(owner: Record<string, unknown>): readonly unknown[] {
  return owner.id === undefined ? [owner.taskId, owner.channelId, owner.artifactId] : [owner.id]
}

/** An artifact's details are sealed as one JSON object; opened, they stand where they were. */
function unfoldDetails(held: Held, text: string) {
  const details: unknown = JSON.parse(text)
  if (typeof details !== 'object' || details === null || Array.isArray(details))
    throw new Error('SEALED_DETAILS_INVALID')
  delete held.owner[held.key]
  for (const [key, value] of Object.entries(details))
    if (typeof value === 'string' && !Object.hasOwn(held.owner, key)) held.owner[key] = value
}

/**
 * Opens every sealed text of an answer in place, each with the key of the workspace that holds it.
 * One that is bound to another record, or that this device cannot open, becomes its placeholder and
 * marks its record `unopened`, so nothing mistakes the placeholder for the person's own words.
 */
export async function openSealedTexts<T>(
  answer: T,
  workspaceId: string | undefined,
  open: (workspaceId: string, seal: SealedText) => Promise<string> | undefined
): Promise<T> {
  const work: Promise<void>[] = []
  const settle = async (held: Held, owners: readonly Record<string, unknown>[], in_?: string) => {
    const seal = parseSealedText(held.text)
    // A check is bound to the task that holds it, details to their artifact; the rest to their own.
    const record = owners.find((owner) =>
      recordIds(owner).some((id) => typeof id === 'string' && id.toLowerCase() === seal?.recordId)
    )
    if (
      seal &&
      in_ &&
      record &&
      FIELDS_OF_KEY[held.key]?.includes(seal.field) &&
      (record !== held.owner) === NESTED.has(seal.field)
    )
      try {
        const opening = open(in_, seal)
        if (opening) {
          const text = await opening
          if (seal.field === 'artifact-details') unfoldDetails(held, text)
          else held.owner[held.key] = text
          return
        }
      } catch {
        // Shown as a placeholder below.
      }
    held.owner[held.key] = seal ? SEALED_TEXT_PLACEHOLDERS[seal.field] : 'Private'
    const marked = record ?? held.owner
    marked.unopened = true
  }
  const visit = (value: unknown, owners: readonly Record<string, unknown>[], in_?: string) => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, owners, in_)
      return
    }
    if (typeof value !== 'object' || value === null) return
    const owner = value as Record<string, unknown>
    const inside = typeof owner.workspaceId === 'string' ? owner.workspaceId : in_
    const within = [owner, ...owners]
    for (const [key, entry] of Object.entries(owner))
      if (isSealedText(entry)) work.push(settle({ key, text: entry, owner }, within, inside))
      else visit(entry, within, inside)
  }
  visit(answer, [], workspaceId)
  await Promise.all(work)
  return answer
}
