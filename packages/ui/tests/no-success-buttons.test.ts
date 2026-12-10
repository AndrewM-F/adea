import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../../..')
const SOURCES = ['apps/web/src', 'apps/desktop/shell/src', 'packages']

/** Every .tsx file under the app sources, leaving out builds and dependencies. */
function tsxFiles(): string[] {
  return SOURCES.flatMap((directory) =>
    (readdirSync(join(root, directory), { recursive: true }) as string[])
      .filter((entry) => entry.endsWith('.tsx'))
      .filter((entry) => !/(^|\/)(node_modules|dist|build)\//.test(entry))
      .map((entry) => join(directory, entry))
  )
}

/**
 * Each `<Button …>` or `<ActionButton …>` opening tag that can draw the success variant: named
 * outright, or as one branch of an expression. An arrow (`=>`) in a handler does not end the tag.
 */
function successButtons(code: string): string[] {
  const tags = code.match(/<(?:Action)?Button\b(?:=>|[^>])*>/g) ?? []
  return tags.filter((tag) =>
    /\bvariant=(?:"success"|'success'|\{[^}]*['"]success['"][^}]*\})/.test(tag)
  )
}

describe('buttons follow the theme', () => {
  test('the check finds a success button and leaves a success badge alone', () => {
    expect(
      successButtons('<Button\n  type="button"\n  variant="success"\n  size="sm"\n>')
    ).toHaveLength(1)
    expect(successButtons('<ActionButton variant={"success"} tooltip="x">')).toHaveLength(1)
    expect(
      successButtons("<Button onClick={() => go()} variant={done() ? 'success' : 'outline'}>")
    ).toHaveLength(1)
    expect(successButtons('<Badge variant="success">Signed in</Badge>')).toEqual([])
    expect(successButtons('<Button variant="default">Start</Button>')).toEqual([])
  })

  test('no button is green: actions use the accent (default) or a neutral variant', () => {
    const offenders = tsxFiles().filter(
      (path) => successButtons(readFileSync(join(root, path), 'utf8')).length > 0
    )
    expect(offenders).toEqual([])
  })
})
