// Migration guard (docs/database-operations.md): a merged migration goes live before the code that needs
// it, while the previous version of octy.ink is still running. So a statement that breaks that version or
// removes stored data needs a written reason in its file, and one that cannot run in the release's single
// transaction is refused. Part of `bun run lint`.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Production already has every migration up to and including this one; the guard starts after it. */
export const LAST_UNGUARDED = '0100_agent_prompt_ids'

/** `-- safe-to-release: <reason>` on a line of its own, for the whole file. */
const REASON = /^[ \t]*--[ \t]*safe-to-release:[ \t]*(\S.*)$/m
const SHORTEST_REASON = 30

const NAME = String.raw`(?:"[^"]+"|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|[\w$]+))*`

/** Statements that delete rows or that the version still running may not survive. */
const RISKS: readonly (readonly [RegExp, string])[] = [
  [
    /\bDROP\s+(?:TABLE|COLUMN|SCHEMA|(?:MATERIALIZED\s+)?VIEW|TYPE|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|OWNED)\b/i,
    'drops something the running version may still use',
  ],
  [/\bTRUNCATE\b/i, 'deletes rows'],
  [/\bDELETE\s+FROM\b/i, 'deletes rows'],
  [
    /\bALTER\s+(?:TABLE|TYPE|SCHEMA|VIEW|SEQUENCE)\b[^;]*\bRENAME\b/i,
    'renames something the running version still uses',
  ],
  [/\bSET\s+DATA\s+TYPE\b/i, 'changes a column type'],
  [new RegExp(String.raw`\bALTER\s+(?:COLUMN\s+)?${NAME}\s+TYPE\b`, 'i'), 'changes a column type'],
  [/\bSET\s+NOT\s+NULL\b/i, 'refuses rows the running version may still write'],
  [/\bREVOKE\b/i, 'takes away access the running version may still need'],
]

/** Statements the release cannot run: it applies everything pending in one transaction. */
const IMPOSSIBLE = /\bCONCURRENTLY\b|^\s*(?:VACUUM|REINDEX|CREATE\s+DATABASE|DROP\s+DATABASE)\b/i

export interface MigrationFinding {
  readonly file: string
  readonly line: number
  readonly message: string
}

const blank = (text: string) => text.replace(/[^\n]/g, ' ')

/** The SQL with comments and quoted text blanked, line for line. Function bodies stay readable. */
export function readableSql(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|E?'(?:[^'\\]|''|\\[\s\S])*'/g, blank)
}

/** A required column without a default: every insert of the running version would fail. */
function addsRequiredColumn(statement: string): boolean {
  return statement
    .split(/,(?![^(]*\))/)
    .some(
      (part) =>
        /\bADD\s+(?:COLUMN\s+)?/i.test(part) &&
        !/\bADD\s+(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE|VALUE)\b/i.test(part) &&
        /\bNOT\s+NULL\b/i.test(part) &&
        !/\b(?:DEFAULT|GENERATED|(?:BIG|SMALL)?SERIAL)\b/i.test(part)
    )
}

export function checkMigration(file: string, sql: string): MigrationFinding[] {
  const reason = sql.match(REASON)?.[1]?.trim() ?? ''
  const findings: MigrationFinding[] = []
  let line = 1
  for (const statement of readableSql(sql).split(';')) {
    const at = line + (statement.match(/^\s*/)![0].match(/\n/g)?.length ?? 0)
    line += statement.match(/\n/g)?.length ?? 0
    if (IMPOSSIBLE.test(statement)) {
      findings.push({
        file,
        line: at,
        message: 'cannot run in a transaction; see "Out-of-band index builds"',
      })
      continue
    }
    if (reason.length >= SHORTEST_REASON) continue
    const risks = new Set(RISKS.filter(([risk]) => risk.test(statement)).map(([, text]) => text))
    if (/\bALTER\s+TABLE\b/i.test(statement) && addsRequiredColumn(statement))
      risks.add('adds a required column without a default, so the running version cannot insert')
    for (const text of risks) findings.push({ file, line: at, message: text })
  }
  return findings
}

/** The journal's migrations after the last one the guard leaves alone, in order. */
export function guardedTags(journal: string, last = LAST_UNGUARDED): string[] {
  const tags = (JSON.parse(journal) as { entries: { tag: string }[] }).entries.map(({ tag }) => tag)
  const index = tags.indexOf(last)
  if (index === -1) throw new Error(`the migration journal no longer holds ${last}`)
  return tags.slice(index + 1)
}

/** What the guard says about a checkout: every finding with how to fix it, or that it passed. */
export function guardMigrations(repository: string): { passed: boolean; report: string } {
  const directory = 'packages/db/drizzle'
  const root = join(repository, directory)
  const tags = guardedTags(readFileSync(join(root, 'meta/_journal.json'), 'utf8'))
  const findings = tags.flatMap((tag) =>
    checkMigration(`${directory}/${tag}.sql`, readFileSync(join(root, `${tag}.sql`), 'utf8'))
  )
  if (findings.length === 0)
    return {
      passed: true,
      report: `Migration guard passed (${tags.length} migration(s) after ${LAST_UNGUARDED})`,
    }
  return {
    passed: false,
    report: [
      ...findings.map(({ file, line, message }) => `${file}:${line}: ${message}`),
      '',
      'Add first, and remove in a later merge, once no released version reads the old shape. When it is safe',
      `now, say why in the file: "-- safe-to-release: <reason>" (at least ${SHORTEST_REASON} characters).`,
      'See docs/database-operations.md, "Migration workflow".',
    ].join('\n'),
  }
}

if (import.meta.main) {
  const { passed, report } = guardMigrations(join(import.meta.dir, '../..'))
  if (!passed) {
    console.error(report)
    process.exit(1)
  }
  console.log(report)
}
