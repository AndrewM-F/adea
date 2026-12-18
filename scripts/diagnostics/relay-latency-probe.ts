#!/usr/bin/env node
// Measures relay latency for the #31 24 h soak (box 5, handoff V4 step 2): one web turn through
// octy.ink to the soak machine, timed from Enter to the answer showing in the conversation.
//
//   setup   sign in, ask this browser's approval, print its code, wait for `adea sessions
//           approve <code>` on a manager machine, confirm the workspace code. Once per profile.
//   probe   send turns and append one CSV row each (--every and --duration to repeat).
//   judge   the verdict over a CSV (scripts/diagnostics/relay-latency-verdict.ts). Exit 0 pass, 1 fail,
//           2 inconclusive.
//
// The browser profile (--profile) keeps the sign-in and the approved relay session key between
// runs, so `setup` happens once. Credentials come from ADEA_PROBE_EMAIL and ADEA_PROBE_PASSWORD
// and are never written anywhere. The CSV holds timings and counts only: no prompt, no answer
// text, no workspace id.
//
// Needs Playwright with Chromium: in a repo checkout `bun install`, then
// `bunx playwright install chromium` once per machine.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomInt } from 'node:crypto'

import type { BrowserContext, BrowserType, Page } from '@playwright/test'

import { LATENCY_COLUMNS, judgeRelayLatency, parseLatencyCsv } from './relay-latency-verdict.ts'

const USAGE = `usage:
  relay-latency-probe.ts setup --profile <dir> [--origin https://octy.ink] [--workspace <name>]
  relay-latency-probe.ts probe --profile <dir> --conversation </chat/<workspace>/<channel>>
                                --machine <label> --csv <file> [--every 1800] [--duration 0]
                                [--timeout 180] [--origin https://octy.ink]
  relay-latency-probe.ts judge --csv <file> [--window 86400] [--every 1800]`

/** The command's --name value options, without their dashes. */
type Options = Map<string, string>

/** One turn's CSV fields. */
interface TurnResult {
  status: string
  latencyMs: number | null
  answers: number
}

function options(argv: readonly string[]): Options {
  const values: Options = new Map()
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]
    if (!name.startsWith('--')) throw new Error(`unexpected "${name}"\n${USAGE}`)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`)
    values.set(name.slice(2), value)
    index += 1
  }
  return values
}

function required(values: Options, name: string): string {
  const value = values.get(name)
  if (!value) throw new Error(`--${name} is required\n${USAGE}`)
  return value
}

async function browser(profile: string): Promise<BrowserContext> {
  let chromium: BrowserType
  try {
    ;({ chromium } = await import('@playwright/test'))
  } catch {
    // Outside a repo checkout the standalone package is enough; it is not a dependency here.
    const standalone = 'playwright'
    ;({ chromium } = (await import(standalone)) as typeof import('@playwright/test'))
  }
  return chromium.launchPersistentContext(profile, { headless: true })
}

async function signIn(page: Page, origin: string): Promise<void> {
  await page.goto(new URL('/sign-in', origin).toString())
  if (!new URL(page.url()).pathname.startsWith('/sign-in')) return
  const email = process.env.ADEA_PROBE_EMAIL
  const password = process.env.ADEA_PROBE_PASSWORD
  if (!email || !password) throw new Error('set ADEA_PROBE_EMAIL and ADEA_PROBE_PASSWORD')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in and continue' }).click()
  await page.waitForURL((url) => !url.pathname.startsWith('/sign-in'), { timeout: 30_000 })
}

async function setup(values: Options): Promise<number> {
  const origin = values.get('origin') ?? 'https://octy.ink'
  const context = await browser(required(values, 'profile'))
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await signIn(page, origin)
    await page.goto(new URL('/approvals', origin).toString())
    const workspace = values.get('workspace')
    const section = workspace
      ? page.locator('section').filter({ hasText: workspace }).first()
      : page.locator('body')
    const ask = section.getByRole('button', { name: /^(Ask my devices|Ask again)$/ })
    if (await ask.isVisible().catch(() => false)) await ask.click()
    const code = section.getByText("This browser's code").locator('..').locator('.font-mono')
    if (await code.isVisible().catch(() => false)) {
      console.log(`browser code: ${(await code.textContent())?.trim()}`)
      console.log('approve it on a manager machine: adea sessions approve <code>')
    }
    const match = section.getByRole('button', { name: 'The codes match' })
    const deadline = Date.now() + 15 * 60_000
    while (Date.now() < deadline) {
      if (await match.isVisible().catch(() => false)) {
        const primary = section.getByText('Workspace code').locator('..').locator('.font-mono')
        console.log(`workspace code: ${(await primary.textContent())?.trim()}`)
        console.log('confirming it: compare it with `adea status` on the approving machine')
        await match.click()
      }
      if (
        await section
          .getByRole('status')
          .filter({ hasText: /^Approved$/ })
          .isVisible()
          .catch(() => false)
      ) {
        console.log('approved: this profile can now probe')
        return 0
      }
      await page.waitForTimeout(5_000)
    }
    console.error('not approved within 15 minutes')
    return 1
  } finally {
    await context.close()
  }
}

/** One turn: Enter to the answer showing, and how many times it shows once settled. */
async function turn(page: Page, values: Options, timeoutMs: number): Promise<TurnResult> {
  const origin = values.get('origin') ?? 'https://octy.ink'
  const machine = required(values, 'machine')
  await signIn(page, origin)
  await page.goto(new URL(required(values, 'conversation'), origin).toString())
  const picker = page.getByRole('button', { name: /^Machine that runs Octy: / })
  await picker.click({ timeout: 30_000 })
  await page.getByRole('menuitemradio', { name: new RegExp(`^${machine}`) }).click()
  // The answer is a number the prompt does not contain, so the prompt never matches it.
  const base = randomInt(1000, 9000)
  const expected = String(base + 1)
  const composer = page.getByRole('region', { name: 'Message composer' }).getByRole('textbox')
  await composer.fill(`Latency probe. Reply with only the number ${base} plus one, digits only.`)
  const answer = page.getByText(new RegExp(`(^|\\D)${expected}(\\D|$)`))
  const started = performance.now()
  await composer.press('Enter')
  try {
    await answer.first().waitFor({ state: 'visible', timeout: timeoutMs })
  } catch {
    return { status: 'timeout', latencyMs: null, answers: await answer.count() }
  }
  const latencyMs = Math.round(performance.now() - started)
  // A duplicate delivery shows up as a second answer shortly after the first.
  await page.waitForTimeout(15_000)
  return { status: 'answered', latencyMs, answers: await answer.count() }
}

async function probe(values: Options): Promise<number> {
  const csv = required(values, 'csv')
  const every = Number(values.get('every') ?? 1800) * 1000
  const duration = Number(values.get('duration') ?? 0) * 1000
  const timeoutMs = Number(values.get('timeout') ?? 180) * 1000
  if (!existsSync(csv)) writeFileSync(csv, `${LATENCY_COLUMNS.join(',')}\n`)
  const machineLabel = required(values, 'machine').replaceAll(',', ' ')
  const end = Date.now() + duration
  let index = 0
  for (;;) {
    const at = Date.now()
    index += 1
    const context = await browser(required(values, 'profile'))
    let result: TurnResult
    try {
      const page = context.pages()[0] ?? (await context.newPage())
      result = await turn(page, values, timeoutMs)
    } catch (error) {
      result = { status: 'error', latencyMs: null, answers: 0 }
      console.error(
        `turn ${index}: ${error instanceof Error ? error.message.split('\n')[0] : error}`
      )
    } finally {
      await context.close()
    }
    const row = [
      new Date(at).toISOString(),
      Math.floor(at / 1000),
      index,
      machineLabel,
      result.status,
      result.latencyMs ?? '',
      result.answers,
    ]
    appendFileSync(csv, `${row.join(',')}\n`)
    console.log(row.join(','))
    if (Date.now() + every > end) return 0
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, at + every - Date.now())))
  }
}

function judge(values: Options): number {
  const { rows, malformed } = parseLatencyCsv(readFileSync(required(values, 'csv'), 'utf8'))
  const result = judgeRelayLatency(rows, {
    ...(values.has('window') ? { windowSeconds: Number(values.get('window')) } : {}),
    ...(values.has('every') ? { intervalSeconds: Number(values.get('every')) } : {}),
  })
  if (malformed.length > 0) {
    result.verdict = 'fail'
    result.reasons.unshift(`malformed rows: ${malformed.join(' ')}`)
  }
  const { stats } = result
  console.log(`verdict: ${result.verdict.toUpperCase()}`)
  console.log(
    `turns ${stats.turns}, answered ${stats.answered}, span ${stats.spanSeconds} s, ` +
      `p50 ${stats.p50Ms ?? '-'} ms, p95 ${stats.p95Ms ?? '-'} ms, max ${stats.maxMs ?? '-'} ms`
  )
  for (const reason of result.reasons) console.log(`- ${reason}`)
  return result.verdict === 'pass' ? 0 : result.verdict === 'fail' ? 1 : 2
}

const [command, ...rest] = process.argv.slice(2)
try {
  const values = options(rest)
  const code =
    command === 'setup'
      ? await setup(values)
      : command === 'probe'
        ? await probe(values)
        : command === 'judge'
          ? judge(values)
          : (console.error(USAGE), 64)
  process.exit(code)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(64)
}
