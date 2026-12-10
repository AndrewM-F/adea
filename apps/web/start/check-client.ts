import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  desktopOnlyClientModule,
  forbiddenClientModule,
  PRIVATE_ENV_NAMES,
} from './client-policy.ts'

/** One built client chunk, as the budgets and the evaluation-order check read it. */
interface ClientChunk {
  readonly file: string
  readonly source: string
  readonly bytes: number
  readonly gzipBytes: number
}

const clientDirectory = fileURLToPath(new URL('../dist/client/', import.meta.url))
const moduleEvidence: unknown = JSON.parse(
  await readFile(new URL('../dist/.checks/client-modules.json', import.meta.url), 'utf8')
)
if (!Array.isArray(moduleEvidence) || moduleEvidence.length === 0)
  throw new Error('Missing client module evidence')
if (!moduleEvidence.every((id) => typeof id === 'string'))
  throw new Error('Invalid client module evidence')
const modules: string[] = moduleEvidence
const forbidden = modules.filter(forbiddenClientModule)
if (forbidden.length) throw new Error(`Server dependencies in client: ${forbidden.join(', ')}`)
// Production web output cannot use the native-only workspace bootstrap. Local
// development supports both lanes; the separate desktop build retains it.
const renderedEvidence: unknown = JSON.parse(
  await readFile(new URL('../dist/.checks/client-rendered-modules.json', import.meta.url), 'utf8')
)
if (
  !Array.isArray(renderedEvidence) ||
  renderedEvidence.length === 0 ||
  !renderedEvidence.every((id) => typeof id === 'string' && modules.includes(id))
)
  throw new Error('Missing or invalid rendered client module evidence')
const renderedModules: string[] = renderedEvidence
const fixtureModules = renderedModules.filter(
  (id) =>
    id.endsWith('/packages/dev-view/src/terminal/fixture-terminal-pane.tsx') ||
    id.endsWith('/packages/dev-view/src/sidebar/fixture-scale.ts')
)
if (fixtureModules.length)
  throw new Error(`Dev View test fixture in production output: ${fixtureModules.join(', ')}`)
const desktopOnlyWorkspaceModules = renderedModules.filter(desktopOnlyClientModule)
if (desktopOnlyWorkspaceModules.length)
  throw new Error(`Desktop-only workspace in web output: ${desktopOnlyWorkspaceModules.join(', ')}`)

// The trimZodLocales Vite plugin narrows zod's locales barrel to English; a
// dependency update that routes around it must be caught here, not in a
// bundle-diff review.
const extraLocales = modules.filter(
  (id) =>
    /zod.*\/v4\/locales\/[^/]+\.js$/.test(id) && !id.endsWith('/en.js') && !id.endsWith('/index.js')
)
if (extraLocales.length)
  throw new Error(`Non-English zod locales in client graph: ${extraLocales.join(', ')}`)

async function filesUnder(directory: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await filesUnder(path)))
    else files.push(path)
  }
  return files
}
const chunks: ClientChunk[] = []
for (const path of await filesUnder(clientDirectory)) {
  if (!path.endsWith('.js')) continue
  const content = await readFile(path, 'utf8')
  for (const name of PRIVATE_ENV_NAMES) {
    if (content.includes(name))
      throw new Error(`Private configuration marker in client output: ${name}`)
  }
  chunks.push({
    file: relative(clientDirectory, path).replaceAll('\\', '/'),
    source: content,
    bytes: Buffer.byteLength(content),
    gzipBytes: gzipSync(content).byteLength,
  })
}
if (chunks.length === 0) throw new Error('No built client JavaScript found; run start:build first')
// zod runs as its schemas are declared, so it must be evaluated before any chunk that declares
// one. A zod chunk that imports another chunk can be part of an import cycle, where the browser
// evaluates a schema module first and zod's classes are still undefined (client-bundle.ts, `zod`).
const zodChunks = chunks.filter(({ file }) => /(?:^|\/)zod-[\w-]+\.js$/.test(file))
if (modules.some((id) => /\/zod\//.test(id)) && zodChunks.length !== 1)
  throw new Error(`zod must build to one chunk of its own, found ${zodChunks.length}`)
for (const { file, source } of zodChunks) {
  const imported = [...source.matchAll(/(?:\bfrom|\bimport)\s*["'](\.\.?\/[^"']+)["']/g)]
  if (imported.length)
    throw new Error(`${file} imports ${imported.map((match) => match[1]).join(', ')}`)
}
// octy.ink serves Octy alone. The workspace ships only in the desktop build, so no chunk of it
// may reach this output (the workspace budgets measure the desktop lane's own graph).
const workspaceChunks = chunks.filter(({ file }) =>
  /(?:^|\/)(?:workspace-mount|workspace-navigation-entry|workspace-shell|conventional-workspace-entry)-/.test(
    file
  )
)
if (workspaceChunks.length)
  throw new Error(
    `Browser workspace in web output: ${workspaceChunks.map(({ file }) => file).join(', ')}`
  )
const total = chunks.reduce(
  (sum, chunk) => ({
    fileCount: sum.fileCount + 1,
    rawBytes: sum.rawBytes + chunk.bytes,
    gzipBytes: sum.gzipBytes + chunk.gzipBytes,
  }),
  { fileCount: 0, rawBytes: 0, gzipBytes: 0 }
)
// Static workspace documents would allow an unexpected route to evade the
// per-request access check. This preview deliberately has no prerendered HTML.
const html = (await filesUnder(clientDirectory)).filter((path) => path.endsWith('.html'))
if (html.length) throw new Error(`Unexpected static HTML in gated preview: ${html.join(', ')}`)
console.log(
  JSON.stringify({
    clientJavaScriptFiles: total.fileCount,
    clientJavaScriptBytes: total.rawBytes,
    clientJavaScriptGzipBytes: total.gzipBytes,
    modules: modules.length,
  })
)
