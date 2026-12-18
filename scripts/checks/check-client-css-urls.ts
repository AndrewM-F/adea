// Every `url()` in a built client stylesheet must name a file the build emitted.
//
// A missing file does not fail loudly at runtime: the desktop shell and the web
// SPA fallback answer an unknown path with index.html, so a font or image that
// never reached the output silently degrades to a fallback (the self-hosted
// fonts were missing this way). This check runs after the client build.

import { Effect } from 'effect'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s][^)]*?))\s*\)/g

/** Where the command reports, so a test can collect what it prints. */
export interface CommandIo {
  log(message: unknown): void
  error(message: unknown): void
}

/** A `url()` reference that no emitted file answers. */
export interface MissingCssUrl {
  readonly stylesheet: string
  readonly url: string
}

/** References that are not files in the build output. */
function external(reference: string): boolean {
  return (
    reference === '' ||
    reference.startsWith('#') ||
    /^(?:data|blob|about):/i.test(reference) ||
    /^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(reference)
  )
}

/** The `url()` references in one stylesheet, in source order. */
export function cssUrls(css: string): string[] {
  const urls: string[] = []
  for (const match of css.matchAll(CSS_URL)) {
    urls.push((match[1] ?? match[2] ?? match[3] ?? '').trim())
  }
  return urls
}

function stylesheetsEffect(directory: string): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const found: string[] = []
    const entries = yield* hostNative(() => readdir(directory, { withFileTypes: true }))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) found.push(...(yield* stylesheetsEffect(path)))
      else if (entry.isFile() && entry.name.endsWith('.css')) found.push(path)
    }
    return found
  })
}

/**
 * The `url()` references in the client's stylesheets that do not resolve to an
 * emitted file. Root-relative references resolve against the client root;
 * relative ones against their stylesheet.
 */
export const unresolvedCssUrlsEffect = (root: string) =>
  Effect.gen(function* () {
    const clientRoot = resolve(root)
    const missing: MissingCssUrl[] = []
    for (const sheet of yield* stylesheetsEffect(clientRoot)) {
      const css = yield* hostNative(() => readFile(sheet, 'utf8'))
      for (const reference of new Set(cssUrls(css))) {
        if (external(reference)) continue
        const path = reference.replace(/[?#].*$/, '')
        let decoded: string
        try {
          decoded = decodeURIComponent(path)
        } catch {
          decoded = path
        }
        const target = decoded.startsWith('/')
          ? join(clientRoot, decoded)
          : resolve(dirname(sheet), decoded)
        const inside = target === clientRoot || target.startsWith(clientRoot + sep)
        const emitted =
          inside && (yield* hostSync(() => existsSync(target) && statSync(target).isFile()))
        if (!emitted) {
          missing.push({ stylesheet: relative(clientRoot, sheet), url: reference })
        }
      }
    }
    return missing
  })

/**
 * The `url()` references in the client's stylesheets that do not resolve to an
 * emitted file. Root-relative references resolve against the client root;
 * relative ones against their stylesheet.
 */
export function unresolvedCssUrls(root: string): Promise<MissingCssUrl[]> {
  return runHostEffect(unresolvedCssUrlsEffect(root))
}

/**
 * Runs the check as a command: `--client PATH`. Reports through `io` and
 * returns the process exit code.
 */
export const mainEffect = (argv: readonly string[], io: CommandIo = console) =>
  Effect.gen(function* () {
    const [mode, target] = argv
    if (mode !== '--client' || !target) {
      return yield* Effect.fail(
        new HostOperationFailure(new Error('usage: check-client-css-urls.ts --client PATH'))
      )
    }
    const missing = yield* unresolvedCssUrlsEffect(target)
    if (missing.length > 0) {
      return yield* Effect.fail(
        new HostOperationFailure(
          new Error(
            `Client stylesheets reference files the build did not emit:\n${missing
              .map(({ stylesheet, url }) => `  ${stylesheet}: ${url}`)
              .join('\n')}`
          )
        )
      )
    }
    io.log(JSON.stringify({ cssUrls: 'resolved' }))
    return 0
  }).pipe(
    Effect.catch(({ original }) =>
      Effect.sync(() => {
        io.error(original instanceof Error ? original.message : original)
        return 1
      })
    )
  )

/**
 * Runs the check as a command: `--client PATH`. Reports through `io` and
 * returns the process exit code.
 */
export function main(argv: readonly string[], io: CommandIo = console): Promise<number> {
  return runHostEffect(mainEffect(argv, io))
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(import.meta.filename)
) {
  await runHostMain(
    mainEffect(process.argv.slice(2)).pipe(
      Effect.map((code) => {
        process.exitCode = code
      })
    )
  )
}
