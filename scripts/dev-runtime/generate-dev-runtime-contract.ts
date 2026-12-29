import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { Data, Effect } from 'effect'

import { hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

type OperationDefinition = {
  body: string
  reply: string
  capabilities: readonly string[]
  resource: string | null
  stream: Readonly<Record<string, unknown>> | null
}

type DevRuntimeRegistry = {
  transportMethods: Readonly<Record<string, string>>
  streamProtocols: Readonly<Record<string, unknown>>
  operations: Readonly<Record<string, OperationDefinition>>
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const inputPath = path.join(root, 'docs/specs/dev-runtime-operations.json')
const outputPath = path.join(root, 'packages/types/src/dev-runtime-registry.ts')
const metadataOutputPath = path.join(root, 'packages/types/src/dev-runtime-metadata.ts')
const operationMetadataDirectory = path.join(
  root,
  'packages/types/src/dev-runtime-operation-metadata'
)
/** The generated sources for one registry, before formatting. */
interface RenderedContract {
  readonly unformattedSource: string
  readonly unformattedMetadataSource: string
  readonly operationMetadataFiles: Map<string, string>
}

function operationMetadataExportName(operation: string): string {
  return `devOperationMetadataFor_${operation.replace(/[^A-Za-z0-9_$]/g, '_')}`
}

function singleQuoted(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

/** Renders the registry into the generated sources. Pure: it reads and writes nothing. */
function renderContract(registry: DevRuntimeRegistry): RenderedContract {
  const operationEntries = Object.entries(registry.operations)

  const operationMetadataExportNames = new Map<string, string>()
  const operationMetadataFileNames = new Map<string, string>()
  for (const [operation] of operationEntries) {
    const exportName = operationMetadataExportName(operation)
    const previousOperation = operationMetadataExportNames.get(exportName)
    if (previousOperation)
      throw new Error(
        `${previousOperation} and ${operation} collide as generated metadata export ${exportName}`
      )
    operationMetadataExportNames.set(exportName, operation)

    const fileName = `${operation.replace(/[^A-Za-z0-9_$]/g, '_')}.ts`
    const previousFileOperation = operationMetadataFileNames.get(fileName)
    if (previousFileOperation)
      throw new Error(
        `${previousFileOperation} and ${operation} collide as generated metadata file ${fileName}`
      )
    if (fileName === 'index.ts' || fileName === 'capabilities.ts')
      throw new Error(`${operation} collides with a reserved generated metadata file`)
    operationMetadataFileNames.set(fileName, operation)
  }

  const operationCapabilities = [
    ...new Set(operationEntries.flatMap(([, definition]) => definition.capabilities)),
  ]
    // The array is built by this call, so sorting it in place is the same
    // result as `toSorted`; the ES2022 library target has no `toSorted`.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))

  const targetIdFields: Record<string, string> = {
    acp_connection: 'acpConnectionId',
    browser_lane: 'browserLaneId',
    cleanup_policy: 'cleanupPolicyId',
    computeruse_lane: 'computerUseLaneId',
    device_inventory: 'inventoryId',
    device_session: 'deviceSessionId',
    foreign_process: 'foreignProcessId',
    janitor_plan: 'planId',
    process: 'processRecordId',
    project: 'projectId',
    pull_request: 'pullRequestId',
    repository: 'repoId',
    runtime_session: 'runtimeSessionId',
    terminal: 'terminalId',
    workspace_root: 'worktreeId',
    worktree: 'worktreeId',
    workspace_path: 'worktreeId',
  }

  function operationDefinition([operation, definition]: [string, OperationDefinition]): string {
    const resourceKind = definition.resource?.split(':')[0]
    if (resourceKind && !targetIdFields[resourceKind])
      throw new Error(`${operation} has unmapped resource kind ${resourceKind}`)
    if (
      definition.capabilities.some(
        (capability, index) =>
          index > 0 && capability.localeCompare(definition.capabilities[index - 1]) <= 0
      )
    )
      throw new Error(`${operation} capabilities must be sorted and unique`)
    const resource = resourceKind
      ? `{ kind: ${JSON.stringify(resourceKind)}, idField: ${JSON.stringify(targetIdFields[resourceKind])} }`
      : 'null'
    const stream = definition.stream ? JSON.stringify(definition.stream) : 'null'
    return `  ${JSON.stringify(operation)}: {\n    body: ${JSON.stringify(definition.body)},\n    capabilities: ${JSON.stringify(definition.capabilities)},\n    reply: ${JSON.stringify(definition.reply)},\n    resource: ${resource},\n    stream: ${stream},\n  }`
  }

  const unformattedSource = `// Generated by scripts/dev-runtime/generate-dev-runtime-contract.ts from\n// docs/specs/dev-runtime-operations.json. Do not edit by hand.\n\nexport const devRuntimeTransportMethods = ${JSON.stringify(registry.transportMethods, null, 2)} as const\n\nexport const devStreamProtocolDefinitions = ${JSON.stringify(registry.streamProtocols, null, 2)} as const\n\nexport const devOperationDefinitions = {\n${Object.entries(registry.operations).map(operationDefinition).join(',\n')}\n} as const\n\nexport const devOperations = /* @__PURE__ */ Object.freeze(Object.keys(devOperationDefinitions)) as readonly (keyof typeof devOperationDefinitions)[]\n`

  function operationMetadataResource(operation: string, definition: OperationDefinition): string {
    const resourceKind = definition.resource?.split(':')[0]
    if (resourceKind && !targetIdFields[resourceKind])
      throw new Error(`${operation} has unmapped resource kind ${resourceKind}`)
    return resourceKind
      ? `{ kind: ${singleQuoted(resourceKind)}, idField: ${singleQuoted(targetIdFields[resourceKind])} }`
      : 'null'
  }

  const operationMetadataFiles = new Map(
    operationEntries.map(([operation, definition]) => {
      const exportName = operationMetadataExportName(operation)
      const fileName = `${operation.replace(/[^A-Za-z0-9_$]/g, '_')}.ts`
      const capabilities = definition.capabilities.map(singleQuoted).join(', ')
      const source = `// Generated by scripts/dev-runtime/generate-dev-runtime-contract.ts from\n// docs/specs/dev-runtime-operations.json. Do not edit by hand.\n\nexport const ${exportName} = {\n  operation: ${singleQuoted(operation)},\n  capabilities: [${capabilities}],\n  resource: ${operationMetadataResource(operation, definition)},\n} as const\n`
      return [fileName, source]
    })
  )

  const operationMetadataCapabilitiesSource = `// Generated by scripts/dev-runtime/generate-dev-runtime-contract.ts from\n// docs/specs/dev-runtime-operations.json. Do not edit by hand.\n// Client-preference-only capabilities remain in the decoder universe, not this provider list.\n\nexport const devOperationCapabilities = Object.freeze([\n${operationCapabilities
    .map((capability) => `  ${singleQuoted(capability)},`)
    .join('\n')}\n] as const)\n`

  const operationMetadataIndexSource = `// Generated by scripts/dev-runtime/generate-dev-runtime-contract.ts from\n// docs/specs/dev-runtime-operations.json. Do not edit by hand.\n\n${operationEntries
    .map(([operation]) => {
      const fileName = `${operation.replace(/[^A-Za-z0-9_$]/g, '_')}`
      return `export * from './${fileName}'`
    })
    .join('\n')}\nexport * from './capabilities'\n`

  // Start-up and every Dev pane load the lookup map, so it is written as two short tables of text:
  // each distinct capability list with its resource, then the operations in registry order. As an
  // object the same facts are three times the size.
  const metadataBindings: string[] = []
  const metadataOperations: string[] = []
  let lineNamespace = ''
  let lineBinding = -1
  for (const [operation, definition] of operationEntries) {
    const [, namespace, name] = /^dev\.([A-Za-z]+)\.([A-Za-z.]+)$/.exec(operation) ?? []
    if (!namespace || !name) throw new Error(`${operation} does not fit the metadata table`)
    const capabilities = definition.capabilities.map((capability) => {
      const short = /^dev\.([A-Za-z.]+)$/.exec(capability)?.[1]
      if (!short) throw new Error(`${capability} does not fit the metadata table`)
      return short
    })
    const resourceKind = definition.resource?.split(':')[0]
    if (resourceKind && !targetIdFields[resourceKind])
      throw new Error(`${operation} has unmapped resource kind ${resourceKind}`)
    const binding = [
      capabilities.join(' '),
      ...(resourceKind ? [resourceKind, targetIdFields[resourceKind]] : []),
    ].join('|')
    if (!metadataBindings.includes(binding)) metadataBindings.push(binding)
    const index = metadataBindings.indexOf(binding)
    if (namespace !== lineNamespace) metadataOperations.push(namespace)
    const switched = namespace !== lineNamespace || index !== lineBinding
    metadataOperations[metadataOperations.length - 1] += `${switched ? ` ${index}` : ''} ${name}`
    lineNamespace = namespace
    lineBinding = index
  }
  const unformattedMetadataSource = `// Generated by scripts/dev-runtime/generate-dev-runtime-contract.ts from
// docs/specs/dev-runtime-operations.json. Do not edit by hand.
// Browser-safe operation metadata; request DSL and reply schema names stay in the server registry.

import type { DevCapability, DevOperation } from './dev-runtime'

export * from './dev-runtime-operation-metadata/index'

type OperationMetadata = Readonly<{
  capabilities: readonly DevCapability[]
  resource: Readonly<{ kind: string; idField: string }> | null
}>

// Every leading "dev." is left out. A line: capabilities|resource kind|id field.
const bindings = \`${metadataBindings.join('\n')}\`

// A line: a namespace, then its operations. A number is the binding of the names after it.
const operations = \`${metadataOperations.join('\n')}\`

function readTables(): Readonly<Record<DevOperation, OperationMetadata>> {
  const entries = bindings.split('\\n').map((line): OperationMetadata => {
    const [names, kind, idField] = line.split('|')
    return {
      capabilities: names ? names.split(' ').map((name) => \`dev.\${name}\` as DevCapability) : [],
      resource: kind ? { kind, idField } : null,
    }
  })
  const metadata = {} as Record<string, OperationMetadata>
  for (const line of operations.split('\\n')) {
    const [namespace, ...words] = line.split(' ')
    let entry = entries[0]
    for (const word of words)
      if (/^\\d/.test(word)) entry = entries[Number(word)]
      else metadata[\`dev.\${namespace}.\${word}\`] = entry
  }
  return metadata as Record<DevOperation, OperationMetadata>
}

export const devOperationMetadata = /* @__PURE__ */ readTables()
`

  return {
    unformattedSource,
    unformattedMetadataSource,
    operationMetadataFiles: new Map<string, string>([
      ...operationMetadataFiles,
      ['capabilities.ts', operationMetadataCapabilitiesSource],
      ['index.ts', operationMetadataIndexSource],
    ]),
  }
}

/** A generator run that stops with this exit status. */
class GeneratorExit extends Data.TaggedError('GeneratorExit')<{ readonly code: number }> {}

/** Formats one generated source the way the repository formats it. */
const formatEffect = (filePath: string, input: string) =>
  Effect.gen(function* () {
    const formatted = yield* hostSync(() =>
      spawnSync(process.execPath, ['fmt', '--no-script', '--stdin-filepath', filePath], {
        cwd: root,
        encoding: 'utf8',
        input,
      })
    )
    if (formatted.status !== 0) {
      process.stderr.write(formatted.stderr)
      return yield* Effect.fail(new GeneratorExit({ code: formatted.status ?? 1 }))
    }
    return formatted.stdout
  })

/** The files the operation metadata directory holds now; a directory entry reads as null. */
const currentOperationMetadataFilesEffect = Effect.gen(function* () {
  const entries = yield* hostNative(() =>
    readdir(operationMetadataDirectory, { withFileTypes: true })
  ).pipe(Effect.orElseSucceed(() => []))
  return new Map(
    yield* Effect.forEach(
      entries,
      (entry) =>
        entry.isFile()
          ? hostNative(() =>
              readFile(path.join(operationMetadataDirectory, entry.name), 'utf8')
            ).pipe(Effect.map((content): [string, string | null] => [entry.name, content]))
          : Effect.succeed<[string, string | null]>([entry.name, null]),
      { concurrency: 'unbounded' }
    )
  )
})

/** Reads a generated file, or the empty string when it is not there. */
const readOrEmpty = (filePath: string) =>
  hostNative(() => readFile(filePath, 'utf8')).pipe(Effect.orElseSucceed(() => ''))

function reportStaleOutput(filePath: string): void {
  console.error(`${path.relative(root, filePath)} is out of date`)
}

/** `--check` fails when a generated file differs; otherwise the files are written. The value is the exit status. */
const generateContractEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const registry = yield* hostNative(() => readFile(inputPath, 'utf8')).pipe(
      Effect.flatMap((text) => hostSync((): DevRuntimeRegistry => JSON.parse(text)))
    )
    const {
      unformattedSource,
      unformattedMetadataSource,
      operationMetadataFiles: expectedOperationMetadataFiles,
    } = yield* hostSync(() => renderContract(registry))
    const source = yield* formatEffect(outputPath, unformattedSource)

    if (argv.includes('--check')) {
      const current = yield* readOrEmpty(outputPath)
      if (current !== source) {
        reportStaleOutput(outputPath)
        return 1
      }
      const currentMetadata = yield* readOrEmpty(metadataOutputPath)
      const formattedMetadata = yield* formatEffect(metadataOutputPath, unformattedMetadataSource)
      if (currentMetadata !== formattedMetadata) {
        reportStaleOutput(metadataOutputPath)
        return 1
      }
      const currentFiles = yield* currentOperationMetadataFilesEffect
      for (const [fileName, expected] of expectedOperationMetadataFiles) {
        if (currentFiles.get(fileName) !== expected) {
          reportStaleOutput(path.join(operationMetadataDirectory, fileName))
          return 1
        }
      }
      for (const fileName of currentFiles.keys()) {
        if (!expectedOperationMetadataFiles.has(fileName)) {
          reportStaleOutput(path.join(operationMetadataDirectory, fileName))
          return 1
        }
      }
      return 0
    }

    const currentFiles = yield* currentOperationMetadataFilesEffect
    const unexpectedFiles = [...currentFiles.keys()].filter(
      (fileName) => !expectedOperationMetadataFiles.has(fileName)
    )
    for (const fileName of unexpectedFiles) {
      const content = currentFiles.get(fileName)
      if (
        typeof content !== 'string' ||
        !content.startsWith(
          '// Generated by scripts/dev-runtime/generate-dev-runtime-contract.ts from\n'
        )
      ) {
        console.error(
          `refusing to overwrite unexpected file ${path.relative(operationMetadataDirectory, path.join(operationMetadataDirectory, fileName))}`
        )
        return 1
      }
    }

    yield* hostNative(() => writeFile(outputPath, source))
    const formattedMetadata = yield* formatEffect(metadataOutputPath, unformattedMetadataSource)
    yield* hostNative(() => writeFile(metadataOutputPath, formattedMetadata))
    yield* hostNative(() => mkdir(operationMetadataDirectory, { recursive: true }))
    yield* Effect.forEach(
      [...expectedOperationMetadataFiles],
      ([fileName, content]) =>
        hostNative(() => writeFile(path.join(operationMetadataDirectory, fileName), content)),
      { concurrency: 'unbounded', discard: true }
    )
    yield* Effect.forEach(
      unexpectedFiles,
      (fileName) => hostNative(() => rm(path.join(operationMetadataDirectory, fileName))),
      { concurrency: 'unbounded', discard: true }
    )
    return 0
  }).pipe(Effect.catchTag('GeneratorExit', (exit) => Effect.succeed(exit.code)))

if (import.meta.main) {
  let exitCode = 1
  await runHostMain(
    generateContractEffect(process.argv.slice(2)).pipe(
      Effect.map((code) => {
        exitCode = code
      })
    )
  )
  if (process.exitCode === undefined && exitCode !== 0) process.exit(exitCode)
}
