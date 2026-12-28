// ACP `elicitation/create` in form mode, as the person's questions: a harness's form (a small JSON
// schema of flat fields) becomes `RuntimeQuestion`s, and their answers become the form's content.
//
// - A form is asked whole or not at all. A field this host cannot show, or could take a wrong
//   answer for (a number, a pattern, a bound on how many to choose), makes the form unsupported,
//   and the driver declines it rather than leave the harness without the field.
// - The question and option ids are positions, never the harness's words.
import type {
  RuntimeQuestion,
  RuntimeQuestionAnswer,
} from '../../../../../../packages/types/src/dev-runtime-interactions'
import { isRecord } from '../../is-record'

type Json = Record<string, unknown>
type Choice = Readonly<{ value: string | boolean; label: string; description?: string }>
/** How one question's answer goes back: the field it fills, and what each option stands for. */
type Field = Readonly<{
  key: string
  multiple: boolean
  values: readonly (string | boolean)[]
  /** The field that takes the person's own words, where the form has one beside its options. */
  textKey?: string
}>

export type AcpForm = Readonly<{ questions: readonly RuntimeQuestion[]; fields: readonly Field[] }>

const MAX_QUESTIONS = 32
const MAX_OPTIONS = 32

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max

/** A text field any answer fits: no pattern, format or length an answer could miss. */
const freeText = (field: Json): boolean =>
  field['type'] === 'string' &&
  field['pattern'] == null &&
  field['format'] == null &&
  field['maxLength'] == null &&
  (field['minLength'] == null || field['minLength'] === 0 || field['minLength'] === 1)

/** The options of a `oneOf`/`anyOf` list, or of a plain `enum`. */
function choicesOf(titled: unknown, plain: unknown): readonly Choice[] | undefined {
  const listed = titled ?? plain
  if (!Array.isArray(listed) || listed.length < 1 || listed.length > MAX_OPTIONS) return undefined
  const choices: Choice[] = []
  for (const entry of listed) {
    const option: Json = isRecord(entry) ? entry : { const: entry }
    const value = option['const']
    const label = bounded(option['title'], 512) ? option['title'] : value
    if (typeof value !== 'string' || !bounded(label, 512)) return undefined
    if (choices.some((choice) => choice.value === value)) return undefined
    const description = option['description']
    const described = typeof description === 'string' && description.trim() !== ''
    if (described && description.length > 2048) return undefined
    choices.push({ value, label, ...(described ? { description } : {}) })
  }
  return choices
}

/** What a field offers to choose from; `undefined` for a text field, `false` for anything else. */
function offered(
  field: Json
): Readonly<{ multiple: boolean; choices: readonly Choice[] }> | undefined | false {
  if (field['type'] === 'boolean')
    return {
      multiple: false,
      choices: [
        { value: true, label: 'Yes' },
        { value: false, label: 'No' },
      ],
    }
  if (field['type'] === 'array') {
    const items = isRecord(field['items']) ? field['items'] : {}
    const choices = choicesOf(items['anyOf'], items['enum'])
    if (!choices) return false
    const { minItems, maxItems } = field
    const anyNumber =
      (minItems == null || minItems === 0 || minItems === 1) &&
      (maxItems == null || (typeof maxItems === 'number' && maxItems >= choices.length))
    return anyNumber && { multiple: true, choices }
  }
  if (field['type'] !== 'string') return false
  if (field['oneOf'] == null && field['enum'] == null) return freeText(field) ? undefined : false
  const choices = choicesOf(field['oneOf'], field['enum'])
  return choices ? { multiple: false, choices } : false
}

/** The questions of an `elicitation/create` request in form mode, or undefined when unsupported. */
export function acpForm(params: Json): AcpForm | undefined {
  const schema = params['requestedSchema']
  if (!isRecord(schema) || !isRecord(schema['properties'])) return undefined
  const properties = schema['properties']
  const required = Array.isArray(schema['required']) ? schema['required'] : []
  if (required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties, key)))
    return undefined
  // OpenCode puts the "type your own answer" of a choice in a text field of its own, `<key>_custom`.
  const ownWords = new Set<string>()
  for (const [key, field] of Object.entries(properties)) {
    const own = `${key}_custom`
    const other = Object.hasOwn(properties, own) ? properties[own] : undefined
    if (!isRecord(field) || field['type'] === 'boolean' || !offered(field)) continue
    if (isRecord(other) && offered(other) === undefined && !required.includes(own))
      ownWords.add(own)
  }
  const questions: RuntimeQuestion[] = []
  const fields: Field[] = []
  for (const [key, field] of Object.entries(properties)) {
    if (ownWords.has(key)) continue
    const choice = isRecord(field) ? offered(field) : false
    const prompt = isRecord(field)
      ? [field['description'], field['title'], params['message']].find(
          (text) => typeof text === 'string' && text.trim() !== ''
        )
      : undefined
    if (choice === false || !bounded(prompt, 4096)) return undefined
    const base = { id: `q${questions.length}`, prompt, required: required.includes(key) }
    const textKey = ownWords.has(`${key}_custom`) ? `${key}_custom` : undefined
    questions.push(
      choice
        ? {
            ...base,
            kind: 'choice',
            multiple: choice.multiple,
            options: choice.choices.map(({ label, description }, position) => ({
              id: `o${position}`,
              label,
              ...(description !== undefined ? { description } : {}),
            })),
            ...(textKey !== undefined ? { allowText: true as const } : {}),
          }
        : { ...base, kind: 'text' }
    )
    fields.push({
      key,
      multiple: choice?.multiple ?? false,
      values: choice?.choices.map(({ value }) => value) ?? [],
      ...(textKey !== undefined ? { textKey } : {}),
    })
  }
  return questions.length >= 1 && questions.length <= MAX_QUESTIONS
    ? { questions, fields }
    : undefined
}

/**
 * The content that answers `form`, a skipped question's field left out, or undefined when an
 * answer does not belong to it.
 */
export function acpFormContent(
  form: AcpForm,
  answers: readonly RuntimeQuestionAnswer[]
): Json | undefined {
  const content: [string, unknown][] = []
  for (const answer of answers) {
    const position = form.questions.findIndex((question) => question.id === answer.questionId)
    const field = form.fields[position]
    if (!field) return undefined
    if ('skipped' in answer) continue
    if ('text' in answer) {
      const key = field.values.length > 0 ? field.textKey : field.key
      if (key === undefined) return undefined
      content.push([key, answer.text])
      continue
    }
    const chosen = answer.optionIds.map((id) => field.values[Number(id.slice(1))])
    if (chosen.some((value) => value === undefined)) return undefined
    if (field.multiple) content.push([field.key, chosen])
    else if (chosen.length === 1) content.push([field.key, chosen[0]])
    else return undefined
  }
  // Built from entries: a field's key is the harness's, and could be `__proto__`.
  return Object.fromEntries(content)
}
