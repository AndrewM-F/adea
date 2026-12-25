// What a built-in automation's agent step does (adea#446). The morning brief and the check-ins run
// on their own, on content the person never looked at first, so no harness, shell, browser or Dev
// session is ever started for them, whatever their stored definition says. Each result is composed
// here: the brief from the connected apps the shell reads itself (morning-brief.ts), and a check-in
// from the check's own typed answer. The person's own automations are not handled here.
import { isRecord } from './local-credentials'
import type { AutomationRunEvidence } from './local-automations'
import { readBriefSources, writeBrief, type BriefRead } from './morning-brief'

type OutputField = Readonly<{
  name: string
  type: 'string' | 'number' | 'boolean'
  required: boolean
}>

export type BuiltInStepResult =
  | Readonly<{
      outcome: 'succeeded'
      summary: string
      output?: Readonly<Record<string, string | number | boolean>>
    }>
  | Readonly<{ outcome: 'failed'; failureCode: string; summary: string }>

const refused = (failureCode: string, summary: string): BuiltInStepResult => ({
  outcome: 'failed',
  failureCode,
  summary,
})

/** The declared fields of `values`, or undefined when a required one has no value of its type. */
function declaredOnly(
  fields: readonly OutputField[],
  values: Readonly<Record<string, string | number | boolean>>
) {
  const output: Record<string, string | number | boolean> = {}
  for (const field of fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined
    if (value !== undefined && typeof value === field.type) output[field.name] = value
    else if (field.required) return undefined
  }
  return output
}

async function brief(
  fields: readonly OutputField[] | undefined,
  read: BriefRead
): Promise<BuiltInStepResult> {
  // Nothing is read for a definition that could not carry the answer.
  const nothing = fields && declaredOnly(fields, { connected: false })
  if (!nothing || !('connected' in nothing))
    return refused('STEP_NO_SOURCES', 'This brief declares an output ADEA does not write.')
  const unread = refused('STEP_SOURCES_UNREAD', 'The connected apps did not answer.')
  let sources
  try {
    sources = await readBriefSources(read)
  } catch {
    return unread
  }
  if (sources.accounts.size === 0)
    return sources.unread.length > 0
      ? unread
      : {
          outcome: 'succeeded',
          summary: 'No apps are connected, so there was nothing to read. No agent was started.',
          output: nothing,
        }
  const text = await writeBrief(read, sources)
  if (text === undefined) return unread
  const output = declaredOnly(fields, { connected: true, brief: text })
  return output && 'brief' in output
    ? {
        outcome: 'succeeded',
        summary: 'Written from the connected apps. No agent was started.',
        output,
      }
    : refused('STEP_OUTPUT_INVALID', 'This brief declares an output ADEA does not write.')
}

function checkIn(
  fields: readonly OutputField[] | undefined,
  steps: AutomationRunEvidence['steps']
): BuiltInStepResult {
  const answer = steps.find((step) => step.kind === 'check' && step.state === 'succeeded')?.output
  const name = isRecord(answer) ? answer.automation : undefined
  const needs = isRecord(answer) ? answer.needs : undefined
  const count = isRecord(answer) ? answer.count : undefined
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 500 ||
    (needs !== 'failed' && needs !== 'approval')
  )
    return refused('STEP_INPUT_MISSING', 'The check gave this check-in nothing to report.')
  const others = typeof count === 'number' && Number.isInteger(count) && count > 1 ? count - 1 : 0
  const more =
    others === 0
      ? ''
      : others === 1
        ? ' One other automation run needs you too.'
        : ` ${others} other automation runs need you too.`
  const values: Readonly<Record<string, string>> =
    needs === 'approval'
      ? { message: `“${name}” is waiting for your approval. Decide in Automations.${more}` }
      : {
          message: `“${name}” failed. Open it in Automations to see why.${more}`,
          suggestionTitle: `Fix “${name}”`,
          suggestionWhy: 'A recent run failed.',
          suggestionFirstStep: 'Read the failed run and find the cause.',
          // The automation, which every check-in that finds it failed names alike: a suggestion
          // the person dismissed never comes back for the same source.
          suggestionSource: `automation:${name}`,
        }
  const output = fields && declaredOnly(fields, values)
  return output
    ? {
        outcome: 'succeeded',
        summary: 'Written from the check’s answer. No agent was started.',
        output,
      }
    : refused('STEP_OUTPUT_INVALID', 'This check-in declares an output ADEA does not write.')
}

/** Settles one agent step of a built-in automation. `read` is all it may do: nothing is started. */
export async function runBuiltInStep(
  builtIn: string,
  claim: Readonly<{ stepId: string; output?: readonly OutputField[] }>,
  steps: AutomationRunEvidence['steps'],
  read: BriefRead
): Promise<BuiltInStepResult> {
  if (builtIn === 'morning-brief' && claim.stepId === 'brief') return brief(claim.output, read)
  if (builtIn === 'check-ins' && claim.stepId === 'check-in') return checkIn(claim.output, steps)
  return refused('STEP_NOT_ALLOWED', 'A built-in automation cannot start an agent.')
}
