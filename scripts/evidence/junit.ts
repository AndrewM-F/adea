import { SaxesParser } from 'saxes'

/** The JUnit receipt of one envelope: its passing titles, its failing titles and its counts. */
export interface JunitReceipt {
  passed: Set<string>
  failed: Set<string>
  passCount: number
  failCount: number
}

/** One testcase frame on the parser stack, with the counts its suite declares and shows. */
interface SuiteFrame {
  name: string
  summary: { expected: Record<string, number>; actual: Record<string, number> } | null
}

/**
 * Runner-produced JUnit receipt: one entry per testcase. A testcase with a failure,
 * error, or skipped child is not passing. Counts are per testcase, so a duplicated
 * title is counted twice. Returns null when the XML has no testcases.
 */
export function parseJunit(xml: string): JunitReceipt | null {
  const passed = new Set<string>()
  const failed = new Set<string>()
  let passCount = 0
  let failCount = 0
  const stack: SuiteFrame[] = []
  let current: { title: string; outcomes: Set<string> } | null = null
  let invalid = false
  const summaryFields = ['tests', 'failures', 'errors', 'skipped']
  const parser = new SaxesParser()
  parser.on('doctype', () => {
    invalid = true
  })
  parser.on('opentag', ({ name, attributes }) => {
    // The parser reads attributes as plain strings here; the cast states that for the reader.
    const attribute = (key: string): unknown => (attributes as Record<string, unknown>)[key]
    const parent = stack.at(-1)?.name
    if (!parent && name !== 'testsuites' && name !== 'testsuite') invalid = true
    if (name === 'testsuites' && parent) invalid = true
    if (name === 'testsuite' && parent && parent !== 'testsuites' && parent !== 'testsuite')
      invalid = true
    if (name === 'testcase') {
      const title = attribute('name')
      if (parent !== 'testsuite' || current || typeof title !== 'string' || !title) {
        invalid = true
      } else {
        current = { title, outcomes: new Set() }
      }
    }
    if (['failure', 'error', 'skipped'].includes(name)) {
      if (current && parent === 'testcase') current.outcomes.add(name)
      else invalid = true
    }
    const summary =
      name === 'testsuites' || name === 'testsuite'
        ? {
            expected: {} as Record<string, number>,
            actual: {
              tests: 0,
              failures: 0,
              errors: 0,
              skipped: 0,
            } as Record<string, number>,
          }
        : null
    if (summary) {
      for (const field of summaryFields) {
        if (!Object.prototype.hasOwnProperty.call(attributes, field)) continue
        const value = attribute(field)
        if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) {
          invalid = true
          continue
        }
        const count = Number(value)
        if (!Number.isSafeInteger(count)) invalid = true
        else summary.expected[field] = count
      }
    }
    stack.push({ name, summary })
  })
  parser.on('closetag', ({ name }) => {
    if (name === 'testcase' && current) {
      for (const frame of stack) {
        if (!frame.summary) continue
        frame.summary.actual.tests += 1
        for (const outcome of current.outcomes) {
          frame.summary.actual[
            outcome === 'failure' ? 'failures' : outcome === 'error' ? 'errors' : 'skipped'
          ] += 1
        }
      }
      if (current.outcomes.size > 0) {
        failed.add(current.title)
        failCount += 1
      } else {
        passed.add(current.title)
        passCount += 1
      }
      current = null
    }
    const closing = stack.at(-1)
    if (!closing || closing.name !== name) invalid = true
    if (closing?.summary) {
      for (const field of summaryFields) {
        if (
          Object.prototype.hasOwnProperty.call(closing.summary.expected, field) &&
          closing.summary.expected[field] !== closing.summary.actual[field]
        ) {
          invalid = true
        }
      }
    }
    stack.pop()
  })
  try {
    parser.write(xml).close()
  } catch {
    return null
  }
  if (invalid) return null
  if (passCount + failCount === 0) return null
  return { passed, failed, passCount, failCount }
}
