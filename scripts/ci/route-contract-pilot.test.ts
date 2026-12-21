import { expect, test } from 'bun:test'
import { assertExecutedRouteContract } from './route-contract-pilot'

const title = 'the selected route answers its client family'
const other = 'an unrelated test'
const report = (...cases: string[]) => `<testsuite>${cases.join('')}</testsuite>`
const passed = (name: string) => `<testcase name="${name}" />`
const skipped = (name: string) => `<testcase name="${name}"><skipped /></testcase>`

test('requires the selected case, while permitting intentionally filtered cases', () => {
  expect(() =>
    assertExecutedRouteContract(report(passed(title), skipped(other)), title)
  ).not.toThrow()
})

test('rejects missing, malformed, all-skipped, or unrelated reports', () => {
  for (const body of [
    '',
    '<testsuite>',
    report(),
    report(skipped(title)),
    report(skipped(title), passed(other)),
    report(passed(title), passed(title)),
    report(`<testcase name="${title}"><failure /></testcase>`),
  ]) {
    expect(() => assertExecutedRouteContract(body, title)).toThrow(
      'Expected one passing JUnit case'
    )
  }
})
