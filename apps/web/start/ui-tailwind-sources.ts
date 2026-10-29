import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'
import { VISITOR_KEYS, type File, type Identifier, type Node } from '@babel/types'

import type { Plugin, ResolvedConfig } from 'vite'

type Selection = { kind: 'execute' | 'side-effect' | 'all' } | { kind: 'named'; names: string[] }

interface RuntimeImport {
  specifier: string
  selection: Selection
}

interface ExportTarget {
  file: string
  selection: Selection
}

interface ParsedModule {
  fileName: string
  syntax: File
  parents: Map<Node, Node>
}

export interface SourceDiscoveryOptions {
  entrypoint: string | string[]
  repositoryRoot: string
  uiPackageRoot: string
  uiSourceRoot: string
  /** Source roots of installed packages (such as the app framework) whose shared views render UI modules. */
  sourcePackageRoots?: string[]
  includeDevLucideImports?: boolean
  resolveId(specifier: string, importer: string): Promise<string | undefined>
}

export interface LucideImportRequirement {
  file: string
  names: string[]
}

export interface UiSourceGraph {
  uiSourceFiles: string[]
  devLucideImports: LucideImportRequirement[]
}

export interface SourceDirectiveOptions {
  files: string[]
  uiPackageRoot: string
  stablePackagePath: string
  stylesheetPath: string
}

export function missingLucideDevShimExports(
  imports: LucideImportRequirement[],
  shimSource: string
): LucideImportRequirement[] {
  const shimExports = new Set<string>()
  const shim = parse(shimSource, { sourceType: 'module', plugins: ['jsx'] })
  for (const statement of shim.program.body) {
    if (
      statement.type !== 'ExportNamedDeclaration' ||
      !statement.source?.value.startsWith('lucide-solid/icons/')
    )
      continue
    for (const element of statement.specifiers) {
      if (element.type === 'ExportSpecifier') {
        shimExports.add(
          element.exported.type === 'Identifier' ? element.exported.name : element.exported.value
        )
      }
    }
  }

  return imports
    .map(({ file, names }) => ({
      file,
      names: names.filter((name) => !shimExports.has(name)).toSorted(),
    }))
    .filter(({ names }) => names.length > 0)
    .toSorted((left, right) => left.file.localeCompare(right.file))
}

export function assertLucideDevShimCoverage(
  imports: LucideImportRequirement[],
  shimSource: string,
  repositoryRoot?: string
): void {
  const missing = missingLucideDevShimExports(imports, shimSource)
  if (missing.length === 0) return

  const details = missing
    .map(({ file, names }) => {
      const displayPath = repositoryRoot
        ? relative(repositoryRoot, file).replaceAll('\\', '/')
        : file
      return `  ${displayPath}: ${names.join(', ')}`
    })
    .join('\n')
  throw new Error(
    `[adea-lucide-dev-shim] missing named exports from the dev shim:\n${details}\n` +
      'Add direct icon exports to apps/web/start/lucide-solid-dev-shim.jsx.'
  )
}

function modulePath(id: string): string {
  const withoutQuery = id.split('?')[0] ?? id
  const absolute = resolve(withoutQuery)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

function inside(path: string, root: string): boolean {
  const pathFromRoot = relative(root, path)
  return (
    pathFromRoot === '' ||
    (pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot))
  )
}

function isWorkspaceSourceFile(
  path: string,
  repositoryRoot: string,
  sourcePackageRoots: readonly string[] = []
): boolean {
  if (sourcePackageRoots.some((root) => inside(path, root))) return true
  if (!inside(path, repositoryRoot)) return false
  const segments = relative(repositoryRoot, path).split(sep)
  return (
    (segments[0] === 'apps' || segments[0] === 'packages') &&
    segments.includes('src') &&
    !segments.includes('node_modules')
  )
}

function isCodeFile(path: string): boolean {
  return ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(extname(path))
}

type ExportEntry = {
  kind: 'star' | 'namespace' | 'named' | 'link'
  source?: string
  exported?: string
  local?: string
}

function exportEntries(parsed: ParsedModule): ExportEntry[] {
  const entries: ExportEntry[] = []
  for (const statement of parsed.syntax.program.body) {
    if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
      entries.push({ kind: 'star', source: statement.source.value })
    } else if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
      const before = entries.length
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ExportNamespaceSpecifier') {
          entries.push({
            kind: 'namespace',
            source: statement.source?.value,
            exported: exportName(specifier.exported),
          })
        } else if (specifier.type === 'ExportSpecifier' && specifier.exportKind !== 'type') {
          entries.push({
            kind: 'named',
            source: statement.source?.value,
            exported: exportName(specifier.exported),
            local: exportName(specifier.local),
          })
        }
      }
      if (statement.source && entries.length === before)
        entries.push({ kind: 'link', source: statement.source.value })
    }
  }
  return entries
}

function exportName(
  node: { type: 'Identifier'; name: string } | { type: 'StringLiteral'; value: string }
): string {
  return node.type === 'Identifier' ? node.name : node.value
}

function bindingNames(node: Node): string[] {
  if (node.type === 'Identifier') return [node.name]
  if (node.type === 'RestElement') return bindingNames(node.argument)
  if (node.type === 'AssignmentPattern') return bindingNames(node.left)
  if (node.type === 'ObjectPattern')
    return node.properties.flatMap((p) =>
      p.type === 'RestElement' ? bindingNames(p.argument) : bindingNames(p.value)
    )
  if (node.type === 'ArrayPattern')
    return node.elements.flatMap((element) => (element ? bindingNames(element) : []))
  return []
}

function declarationNames(node: Node | null | undefined): string[] {
  if (!node || ('declare' in node && node.declare)) return []
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'ClassDeclaration' ||
    node.type === 'TSEnumDeclaration' ||
    node.type === 'TSModuleDeclaration'
  )
    return node.id?.type === 'Identifier' ? [node.id.name] : []
  if (node.type === 'VariableDeclaration')
    return node.declarations.flatMap((declaration) => bindingNames(declaration.id))
  return []
}

function exportedNames(statement: Node): string[] {
  if (
    statement.type === 'ExportDefaultDeclaration' &&
    (statement.declaration.type === 'TSInterfaceDeclaration' ||
      ('declare' in statement.declaration && statement.declaration.declare))
  )
    return []
  if (statement.type === 'ExportDefaultDeclaration')
    return [...declarationNames(statement.declaration), 'default']
  if (statement.type === 'TSExportAssignment') return ['default']
  if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type')
    return declarationNames(statement.declaration)
  return []
}

function readModule(path: string, cache: Map<string, ParsedModule>): ParsedModule {
  const file = modulePath(path)
  const cached = cache.get(file)
  if (cached) return cached
  const source = readFileSync(file, 'utf8')
  const extension = extname(file)
  const syntax = parse(source, {
    sourceType: 'unambiguous',
    tokens: true,
    plugins: [
      ...(['.ts', '.tsx', '.mts', '.cts'].includes(extension) ? ['typescript' as const] : []),
      ...(extension === '.tsx' || extension === '.jsx' ? ['jsx' as const] : []),
    ],
  })
  const parents = new Map<Node, Node>()
  walkSyntax(syntax, (node, parent) => {
    if (parent) parents.set(node, parent)
  })
  const parsed: ParsedModule = {
    fileName: file,
    syntax,
    parents,
  }
  cache.set(file, parsed)
  return parsed
}

function walkSyntax(root: Node, visit: (node: Node, parent?: Node) => void): void {
  const walk = (node: Node, parent?: Node) => {
    visit(node, parent)
    for (const key of VISITOR_KEYS[node.type] ?? []) {
      const value = (node as unknown as Record<string, unknown>)[key]
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === 'object' && 'type' in child) walk(child as Node, node)
      }
    }
  }
  walk(root)
}

function staticString(node: Node | undefined): string | undefined {
  if (node?.type === 'StringLiteral') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined
  return undefined
}

function namespaceSelection(
  root: Node,
  binding: Identifier,
  excludedNode?: Node
): Selection | undefined {
  const names = new Set<string>()
  let opaqueUse = false
  let used = false
  let shadowed = false
  walkSyntax(root, (node, parent) => {
    if (
      node === excludedNode ||
      !parent ||
      (node.type !== 'Identifier' && node.type !== 'JSXIdentifier') ||
      node.name !== binding.name ||
      node === binding
    )
      return
    // Any same-named declaration makes selection conservative, including shadowed parameters.
    if (
      node.type === 'Identifier' &&
      ((parent.type === 'VariableDeclarator' && parent.id === node) ||
        ((parent.type === 'FunctionDeclaration' ||
          parent.type === 'FunctionExpression' ||
          parent.type === 'ClassDeclaration' ||
          parent.type === 'ClassExpression') &&
          parent.id === node) ||
        ((parent.type === 'FunctionDeclaration' ||
          parent.type === 'FunctionExpression' ||
          parent.type === 'ArrowFunctionExpression') &&
          parent.params.includes(node)) ||
        (parent.type === 'CatchClause' && parent.param === node))
    )
      shadowed = true
    // Ignore identifiers inside the import declaration containing the binding.
    if (parent.type === 'ImportNamespaceSpecifier') return
    if (parent.type === 'JSXMemberExpression' && parent.object === node) {
      names.add(parent.property.name)
      used = true
    } else if (parent.type === 'JSXMemberExpression' && parent.property === node) {
      // This is a JSX property name, not the namespace binding.
    } else if (
      (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
      parent.object === node
    ) {
      const name = parent.computed
        ? staticString(parent.property)
        : parent.property.type === 'Identifier'
          ? parent.property.name
          : undefined
      if (name === undefined) opaqueUse = true
      else names.add(name)
      used = true
    } else if (
      (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
      parent.property === node &&
      !parent.computed
    ) {
      // Property names are not references to the binding.
    } else {
      opaqueUse = true
      used = true
    }
  })
  if (!used) return undefined
  if (shadowed || opaqueUse) return { kind: 'all' }
  return { kind: 'named', names: [...names].toSorted() }
}

function importSelection(
  declaration: Extract<Node, { type: 'ImportDeclaration' }>,
  sourceFile: File
): Selection | undefined {
  if (!declaration.specifiers.length) {
    // Babel represents both `import 'x'` and `import {} from 'x'` with an
    // empty specifier list. Tokens distinguish them even with comments.
    const tokens = (sourceFile.tokens ?? []) as {
      start: number
      end: number
      type: { label?: string } | string
    }[]
    const hasBraces = tokens.some(
      (token) =>
        token.start >= declaration.start! &&
        token.end <= declaration.source.start! &&
        typeof token.type !== 'string' &&
        token.type.label === '{'
    )
    return hasBraces ? undefined : { kind: 'side-effect' }
  }
  if (declaration.importKind === 'type') return undefined
  const names = new Set<string>()
  for (const specifier of declaration.specifiers) {
    if (specifier.type === 'ImportDefaultSpecifier') names.add('default')
    else if (specifier.type === 'ImportNamespaceSpecifier')
      return namespaceSelection(sourceFile, specifier.local, declaration)
    else if (specifier.importKind !== 'type')
      names.add(
        specifier.imported.type === 'Identifier'
          ? specifier.imported.name
          : specifier.imported.value
      )
  }
  return names.size ? { kind: 'named', names: [...names].toSorted() } : undefined
}

function dynamicSelection(call: Node, parsed: ParsedModule): Selection {
  let current: Node | undefined = call
  while ((current = parsed.parents.get(current))) {
    if (
      current.type === 'CallExpression' &&
      current.callee.type === 'MemberExpression' &&
      !current.callee.computed &&
      current.callee.property.type === 'Identifier' &&
      current.callee.property.name === 'then'
    ) {
      const callback = current.arguments[0]
      const parameter =
        callback &&
        (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression')
          ? callback.params[0]
          : undefined
      if (parameter?.type === 'Identifier' && callback) {
        const selection = namespaceSelection(callback, parameter)
        if (selection) return selection
      } else if (parameter?.type === 'ObjectPattern') {
        const names: string[] = []
        for (const element of parameter.properties) {
          if (
            element.type !== 'ObjectProperty' ||
            element.computed ||
            element.value.type === 'ObjectPattern'
          )
            return { kind: 'all' }
          const key = element.key
          const name =
            key.type === 'Identifier'
              ? key.name
              : key.type === 'StringLiteral' || key.type === 'NumericLiteral'
                ? String(key.value)
                : undefined
          if (name === undefined) return { kind: 'all' }
          names.push(name)
        }
        if (names.length) return { kind: 'named', names: names.toSorted() }
      }
      return { kind: 'all' }
    }
    if (current.type.endsWith('Statement') || current.type === 'Program') break
  }
  return { kind: 'all' }
}

function runtimeImports(parsed: ParsedModule): RuntimeImport[] {
  const imports: RuntimeImport[] = []
  walkSyntax(parsed.syntax, (node) => {
    if (node.type === 'ImportDeclaration') {
      const selection = importSelection(node, parsed.syntax)
      if (selection) imports.push({ specifier: node.source.value, selection })
    } else if (node.type === 'ImportExpression') {
      const specifier = staticString(node.source)
      if (specifier === undefined)
        throw new Error(
          `[adea-ui-tailwind-sources] non-literal runtime import in ${parsed.fileName}; use a literal import path so shared UI sources remain discoverable`
        )
      imports.push({ specifier, selection: dynamicSelection(node, parsed) })
    } else if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'require' &&
      node.arguments[0]?.type === 'StringLiteral'
    ) {
      imports.push({ specifier: node.arguments[0].value, selection: { kind: 'all' } })
    }
  })
  return imports
}

interface DevLucideCollectionOptions {
  entrypoints: string[]
  repositoryRoot: string
  uiSourceRoot: string
  sourcePackageRoots: string[]
  resolveId(specifier: string, importer: string): Promise<string | undefined>
  cache: Map<string, ParsedModule>
}

async function collectDevLucideImports(
  options: DevLucideCollectionOptions
): Promise<LucideImportRequirement[]> {
  const visited = new Set<string>()
  const imports = new Map<string, Set<string>>()

  const record = (file: string, selection: Selection): void => {
    if (!inside(file, options.uiSourceRoot)) return
    if (selection.kind === 'all' || selection.kind === 'side-effect') {
      const reason = selection.kind === 'all' ? 'opaque or namespace' : 'side-effect-only'
      throw new Error(
        `[adea-lucide-dev-shim] ${reason} runtime import of 'lucide-solid' in ${file}; use named icon imports so the dev shim can be checked without loading the full catalogue`
      )
    }
    // Only a named import contributes icon names. An `execute` selection
    // (a bare module import) records no names, so iterating `selection.names`
    // here would have thrown on it at runtime.
    if (selection.kind === 'named') {
      const names = imports.get(file) ?? new Set<string>()
      for (const name of selection.names) names.add(name)
      imports.set(file, names)
    }
  }

  const visit = async (path: string): Promise<void> => {
    const file = modulePath(path)
    const inUi = inside(file, options.uiSourceRoot)
    if (
      !isCodeFile(file) ||
      (!inUi && !isWorkspaceSourceFile(file, options.repositoryRoot, options.sourcePackageRoots)) ||
      visited.has(file)
    )
      return
    visited.add(file)

    const parsed = readModule(file, options.cache)
    const visitDependency = async (specifier: string, isReexport = false): Promise<void> => {
      if (specifier === 'lucide-solid') return
      const resolved = await options.resolveId(specifier, file)
      if (!resolved) {
        const isPublishedUiImport =
          specifier === '@adea-ai/ui' || specifier.startsWith('@adea-ai/ui/')
        if (inUi || isPublishedUiImport) {
          throw new Error(
            `[adea-ui-tailwind-sources] unable to resolve ${isReexport ? 're-export' : 'runtime import'} '${specifier}' from ${file}`
          )
        }
        return
      }

      const target = modulePath(resolved)
      if (
        isCodeFile(target) &&
        (inside(target, options.uiSourceRoot) ||
          isWorkspaceSourceFile(target, options.repositoryRoot, options.sourcePackageRoots))
      )
        await visit(target)
    }

    for (const dependency of runtimeImports(parsed)) {
      if (dependency.specifier === 'lucide-solid') record(file, dependency.selection)
      else await visitDependency(dependency.specifier)
    }

    for (const entry of exportEntries(parsed)) {
      if (!entry.source) continue
      if (entry.source === 'lucide-solid') {
        if (entry.kind === 'link') record(file, { kind: 'named', names: [] })
        else if (entry.kind !== 'named') record(file, { kind: 'all' })
        else record(file, { kind: 'named', names: [entry.local!] })
      } else await visitDependency(entry.source, true)
    }
  }

  // Vite serves the published package as native ESM. Static imports and
  // re-exports are linked even when the consumer selects one root-barrel name.
  // Literal dynamic imports are also preflighted without importing or executing
  // them, so lazy features cannot fail later with a missing shim export.
  for (const entrypoint of options.entrypoints) await visit(entrypoint)

  return [...imports]
    .map(([file, names]) => ({ file, names: [...names].toSorted() }))
    .toSorted((left, right) => left.file.localeCompare(right.file))
}

function localRuntimeBinding(
  file: string,
  localName: string,
  cache: Map<string, ParsedModule>
): RuntimeImport | undefined {
  for (const statement of readModule(file, cache).syntax.program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue
    for (const binding of statement.specifiers) {
      if (binding.local.name !== localName) continue
      if (binding.type === 'ImportDefaultSpecifier')
        return {
          specifier: statement.source.value,
          selection: { kind: 'named', names: ['default'] },
        }
      if (binding.type === 'ImportNamespaceSpecifier')
        return { specifier: statement.source.value, selection: { kind: 'all' } }
      if (binding.importKind !== 'type')
        return {
          specifier: statement.source.value,
          selection: { kind: 'named', names: [exportName(binding.imported)] },
        }
    }
  }
  return undefined
}

function hasLocalRuntimeBinding(
  file: string,
  localName: string,
  cache: Map<string, ParsedModule>
): boolean {
  return readModule(file, cache).syntax.program.body.some((statement) =>
    declarationNames(
      statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    ).includes(localName)
  )
}

function modifierExport(file: string, name: string, cache: Map<string, ParsedModule>): boolean {
  return readModule(file, cache).syntax.program.body.some((statement) =>
    exportedNames(statement).includes(name)
  )
}

export async function collectUiSourceGraph(
  options: SourceDiscoveryOptions
): Promise<UiSourceGraph> {
  const repositoryRoot = realpathSync(options.repositoryRoot)
  const uiSourceRoot = realpathSync(options.uiSourceRoot)
  const sourcePackageRoots = (options.sourcePackageRoots ?? []).map((root) => realpathSync(root))
  const entrypoints = (
    Array.isArray(options.entrypoint) ? options.entrypoint : [options.entrypoint]
  ).map((entrypoint) => realpathSync(entrypoint))
  const cache = new Map<string, ParsedModule>()
  const visited = new Set<string>()
  const files = new Set<string>()
  const publishedUiResolutions: string[] = []

  const resolveImport = async (
    specifier: string,
    importer: string,
    selection: Selection
  ): Promise<void> => {
    const importerIsUi = inside(importer, uiSourceRoot)
    const isPublishedUiImport = specifier === '@adea-ai/ui' || specifier.startsWith('@adea-ai/ui/')
    const resolved = await options.resolveId(specifier, importer)
    if (isPublishedUiImport)
      publishedUiResolutions.push(`${specifier} -> ${resolved ?? '(unresolved)'}`)
    if (!resolved) {
      if (isPublishedUiImport || importerIsUi)
        throw new Error(
          `[adea-ui-tailwind-sources] unable to resolve runtime import '${specifier}' from ${importer}`
        )
      return
    }

    const target = modulePath(resolved)
    if (!isCodeFile(target)) return
    if (isPublishedUiImport && !inside(target, uiSourceRoot)) {
      throw new Error(
        `[adea-ui-tailwind-sources] '${specifier}' resolved outside published UI source: ${target}`
      )
    }
    if (
      inside(target, uiSourceRoot) ||
      isWorkspaceSourceFile(target, repositoryRoot, sourcePackageRoots)
    ) {
      await visit(target, selection)
      return
    }
  }

  const resolveExportTargets = async (
    file: string,
    name: string,
    chain: Set<string>
  ): Promise<ExportTarget[]> => {
    const key = `${file}\0${name}`
    if (chain.has(key)) return []
    const nextChain = new Set(chain).add(key)
    const parsed = readModule(file, cache)
    const targets: ExportTarget[] = []

    if (modifierExport(file, name, cache)) targets.push({ file, selection: { kind: 'execute' } })

    for (const entry of exportEntries(parsed)) {
      const specifier = entry.source
      if (specifier) {
        if (entry.kind === 'star') {
          if (name === 'default') continue
          if (specifier === 'lucide-solid') {
            targets.push({ file, selection: { kind: 'execute' } })
            continue
          }
          const resolved = await options.resolveId(specifier, file)
          if (resolved)
            targets.push(...(await resolveExportTargets(modulePath(resolved), name, nextChain)))
          else if (inside(file, uiSourceRoot))
            throw new Error(
              `[adea-ui-tailwind-sources] unable to resolve re-export '${specifier}' from ${file}`
            )
        } else if (entry.exported === name) {
          if (specifier === 'lucide-solid') {
            targets.push({ file, selection: { kind: 'execute' } })
            continue
          }
          const resolved = await options.resolveId(specifier, file)
          if (resolved)
            targets.push({
              file: modulePath(resolved),
              selection:
                entry.kind === 'namespace'
                  ? { kind: 'all' }
                  : { kind: 'named', names: [entry.local!] },
            })
          else if (entry.kind === 'named' && inside(file, uiSourceRoot))
            throw new Error(
              `[adea-ui-tailwind-sources] unable to resolve re-export '${specifier}' from ${file}`
            )
        }
      } else if (entry.kind === 'named' && entry.exported === name) {
        const imported = localRuntimeBinding(file, entry.local!, cache)
        if (imported) {
          const resolved = await options.resolveId(imported.specifier, file)
          if (resolved) targets.push({ file: modulePath(resolved), selection: imported.selection })
          else if (inside(file, uiSourceRoot))
            throw new Error(
              `[adea-ui-tailwind-sources] unable to resolve local re-export '${imported.specifier}' from ${file}`
            )
        } else if (hasLocalRuntimeBinding(file, entry.local!, cache))
          targets.push({ file, selection: { kind: 'execute' } })
      }
    }
    if (name === 'default') {
      for (const statement of parsed.syntax.program.body) {
        if (
          statement.type !== 'ExportDefaultDeclaration' ||
          statement.declaration.type !== 'Identifier'
        )
          continue
        const imported = localRuntimeBinding(file, statement.declaration.name, cache)
        if (imported) {
          const resolved = await options.resolveId(imported.specifier, file)
          if (resolved) targets.push({ file: modulePath(resolved), selection: imported.selection })
        } else targets.push({ file, selection: { kind: 'execute' } })
      }
    }

    return deduplicateTargets(targets)
  }

  const runtimeExportNames = async (file: string, chain: Set<string>): Promise<string[]> => {
    if (chain.has(file)) return []
    const nextChain = new Set(chain).add(file)
    const parsed = readModule(file, cache)
    const names = new Set(parsed.syntax.program.body.flatMap(exportedNames))
    for (const entry of exportEntries(parsed)) {
      if (!entry.source) {
        if (entry.exported) names.add(entry.exported)
        continue
      }
      if (entry.source === 'lucide-solid' && entry.kind === 'star') continue
      const resolved = await options.resolveId(entry.source, file)
      if (!resolved) {
        if (inside(file, uiSourceRoot))
          throw new Error(
            `[adea-ui-tailwind-sources] unable to resolve re-export '${entry.source}' from ${file}`
          )
        continue
      }
      if (entry.kind === 'star') {
        for (const name of await runtimeExportNames(modulePath(resolved), nextChain))
          if (name !== 'default') names.add(name)
      } else if (entry.exported) names.add(entry.exported)
    }
    return [...names].toSorted()
  }

  const visit = async (path: string, selection: Selection): Promise<void> => {
    const file = modulePath(path)
    if (!isCodeFile(file)) return
    if (
      !inside(file, uiSourceRoot) &&
      !isWorkspaceSourceFile(file, repositoryRoot, sourcePackageRoots)
    )
      return
    const key = `${file}\0${selection.kind === 'named' ? selection.names.join(',') : selection.kind}`
    if (visited.has(key)) return
    visited.add(key)
    const parsed = readModule(file, cache)
    const isUiSource = inside(file, uiSourceRoot)
    if (isUiSource) files.add(file)

    const moduleImports = runtimeImports(parsed)
    // Follow all runtime imports of every visited module. Even when a module
    // is reached through a side-effect import, its own imports may execute
    // setup code or register UI components needed by the consumer.
    for (const dependency of moduleImports) {
      await resolveImport(dependency.specifier, file, dependency.selection)
    }

    if (selection.kind === 'execute' || selection.kind === 'side-effect') return
    const names =
      selection.kind === 'named' ? selection.names : await runtimeExportNames(file, new Set())
    for (const name of names) {
      const targets = await resolveExportTargets(file, name, new Set())
      if (!targets.length) {
        throw new Error(
          `[adea-ui-tailwind-sources] unable to resolve runtime export '${name}' from ${file}`
        )
      }
      for (const target of targets) await visit(target.file, target.selection)
    }
  }

  for (const entrypoint of entrypoints) await visit(entrypoint, { kind: 'execute' })
  if (files.size === 0)
    throw new Error(
      `[adea-ui-tailwind-sources] the client import graph resolved no shared UI source files from ${entrypoints.join(', ')}; package imports: ${publishedUiResolutions.slice(0, 8).join('; ') || '(none)'}`
    )
  return {
    uiSourceFiles: [...files].toSorted(),
    devLucideImports:
      options.includeDevLucideImports === false
        ? []
        : await collectDevLucideImports({
            entrypoints,
            repositoryRoot,
            uiSourceRoot,
            sourcePackageRoots,
            resolveId: options.resolveId,
            cache,
          }),
  }
}

export async function collectUiSourceFiles(options: SourceDiscoveryOptions): Promise<string[]> {
  return (await collectUiSourceGraph({ ...options, includeDevLucideImports: false })).uiSourceFiles
}

function deduplicateTargets(targets: ExportTarget[]): ExportTarget[] {
  const unique = new Map<string, ExportTarget>()
  for (const target of targets) {
    const key = `${target.file}\0${target.selection.kind === 'named' ? target.selection.names.join(',') : target.selection.kind}`
    unique.set(key, target)
  }
  return [...unique.values()]
}

export function formatUiSourceDirectives(options: SourceDirectiveOptions): string {
  const packageRoot = realpathSync(options.uiPackageRoot)
  const stylesheetDirectory = dirname(resolve(options.stylesheetPath))
  const sources = options.files
    .map((path) => realpathSync(path))
    .toSorted()
    .map((file) => {
      if (!inside(file, packageRoot))
        throw new Error(`[adea-ui-tailwind-sources] source is outside published package: ${file}`)
      const stableFile = resolve(options.stablePackagePath, relative(packageRoot, file))
      const relativePath = relative(stylesheetDirectory, stableFile).replaceAll('\\', '/')
      if (isAbsolute(relativePath))
        throw new Error(
          `[adea-ui-tailwind-sources] generated source path is not portable: ${relativePath}`
        )
      return `@source '${relativePath}';`
    })
  return `${sources.join('\n')}\n`
}

export function renderedUiSourcePaths(renderedModules: string[]): string[] {
  const prefix = '<dependencies>/@adea-ai/ui/'
  return renderedModules
    .filter((id) => id.startsWith(`${prefix}src/`))
    .map((id) => id.slice(prefix.length))
    .toSorted()
}

export function missingRenderedUiSourcePaths(
  renderedModules: string[],
  generatedSources: string[]
): string[] {
  const sources = new Set(generatedSources)
  return renderedUiSourcePaths(renderedModules).filter((path) => !sources.has(path))
}

function writeIfChanged(path: string, content: string) {
  let current: string | undefined
  try {
    current = readFileSync(path, 'utf8')
  } catch {
    // The first invocation creates the ignored generated file.
  }
  if (current === content) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/**
 * The framework package's published `src` directory holding `file`: the
 * nearest `src` ancestor whose parent is the @adea-ai/app-framework package.
 * Its views live in subdirectories (`src/views`) and import across `src`.
 */
function frameworkSourceRoot(file: string): string {
  for (
    let directory = dirname(file);
    dirname(directory) !== directory;
    directory = dirname(directory)
  ) {
    if (basename(directory) !== 'src') continue
    try {
      const manifest = JSON.parse(readFileSync(resolve(directory, '../package.json'), 'utf8')) as {
        name?: unknown
      }
      if (manifest.name === '@adea-ai/app-framework') return directory
    } catch {
      // Not the package root; keep walking up.
    }
  }
  return dirname(file)
}

interface UiSourcePluginOptions {
  checkLucideDevShim?: boolean
}

function uiSourcePlugin(webRoot: string, options: UiSourcePluginOptions): Plugin {
  let uiRoot = ''
  let uiSourceRoot = ''
  let sourcePackageRoots: string[] = []
  let repositoryRoot = ''
  let stablePackagePath = ''
  let shimPath = ''
  let checkLucideDevShim = false
  let generatedFiles: string[] = []

  return {
    name: 'adea-selective-ui-tailwind-sources',
    enforce: 'pre',
    async configResolved(config: ResolvedConfig) {
      const entrypoints = [
        resolve(webRoot, 'src/start/client.tsx'),
        // TanStack Start injects the router through StartClient's runtime; it
        // is not a source import from client.tsx, so include its real app entry.
        resolve(webRoot, 'src/start/router.tsx'),
      ]
      repositoryRoot = realpathSync(resolve(webRoot, '../..'))
      checkLucideDevShim = options.checkLucideDevShim === true && config.command === 'serve'
      const resolver = config.createResolver()
      const manifest = await resolver('@adea-ai/ui/package.json', entrypoints[0], false, false)
      if (!manifest)
        throw new Error('[adea-ui-tailwind-sources] unable to resolve @adea-ai/ui/package.json')
      uiRoot = realpathSync(dirname(modulePath(manifest)))
      uiSourceRoot = realpathSync(resolve(uiRoot, 'src'))
      // The framework's shared views (Help Center and friends) import shared
      // UI modules from its published source, so its graph counts as ours.
      const framework = await resolver(
        '@adea-ai/app-framework/app-help',
        entrypoints[0],
        false,
        false
      )
      const frameworkSource = framework
        ? frameworkSourceRoot(realpathSync(modulePath(framework)))
        : undefined
      if (frameworkSource && basename(frameworkSource) !== 'src')
        throw new Error(
          `[adea-ui-tailwind-sources] @adea-ai/app-framework resolved outside its published source: ${frameworkSource}`
        )
      sourcePackageRoots = frameworkSource ? [frameworkSource] : []
      stablePackagePath = resolve(webRoot, 'node_modules/@adea-ai/ui')
      shimPath = resolve(webRoot, 'start/lucide-solid-dev-shim.jsx')
      // A fresh hoisted install may not materialise apps/web/node_modules at
      // all, while the generated directives and Tailwind's scan reference the
      // package through this stable path — materialise the link instead of
      // failing the build on the install layout.
      if (!existsSync(dirname(stablePackagePath)))
        mkdirSync(dirname(stablePackagePath), { recursive: true })
      if (!existsSync(stablePackagePath)) symlinkSync(uiRoot, stablePackagePath, 'dir')
      if (realpathSync(stablePackagePath) !== uiRoot) {
        throw new Error(
          `[adea-ui-tailwind-sources] stable package link ${stablePackagePath} does not resolve to ${uiRoot}`
        )
      }

      const stylesheetPath = resolve(webRoot, 'node_modules/.cache/adea-ui-tailwind-sources.css')
      const manifestPath = resolve(webRoot, 'node_modules/.cache/adea-ui-tailwind-sources.json')
      const graph = await collectUiSourceGraph({
        entrypoint: entrypoints,
        repositoryRoot,
        uiPackageRoot: uiRoot,
        uiSourceRoot,
        sourcePackageRoots,
        includeDevLucideImports: checkLucideDevShim,
        resolveId: (specifier, importer) => resolver(specifier, importer, false, false),
      })
      generatedFiles = graph.uiSourceFiles
      if (checkLucideDevShim)
        assertLucideDevShimCoverage(
          graph.devLucideImports,
          readFileSync(shimPath, 'utf8'),
          repositoryRoot
        )
      const directives = formatUiSourceDirectives({
        files: generatedFiles,
        uiPackageRoot: uiRoot,
        stablePackagePath,
        stylesheetPath,
      })
      const packageRelativePaths = generatedFiles
        .map((file) => relative(uiRoot, file).replaceAll('\\', '/'))
        .toSorted()
      writeIfChanged(stylesheetPath, directives)
      writeIfChanged(manifestPath, `${JSON.stringify(packageRelativePaths, null, 2)}\n`)
    },
    configureServer(server) {
      server.watcher.add(resolve(webRoot, 'src'))
      server.watcher.add(resolve(webRoot, '../../packages'))
      if (checkLucideDevShim) server.watcher.add(shimPath)
    },
    async handleHotUpdate({ file, server }) {
      if (!generatedFiles.length || !isCodeFile(file)) return
      const before = generatedFiles
      const config = server.config
      const resolver = config.createResolver()
      const entrypoint = [
        resolve(webRoot, 'src/start/client.tsx'),
        resolve(webRoot, 'src/start/router.tsx'),
      ]
      const graph = await collectUiSourceGraph({
        entrypoint,
        repositoryRoot,
        uiPackageRoot: uiRoot,
        uiSourceRoot,
        sourcePackageRoots,
        includeDevLucideImports: checkLucideDevShim,
        resolveId: (specifier, importer) => resolver(specifier, importer, false, false),
      })
      if (checkLucideDevShim)
        assertLucideDevShimCoverage(
          graph.devLucideImports,
          readFileSync(shimPath, 'utf8'),
          repositoryRoot
        )
      const next = graph.uiSourceFiles
      const previousSources = formatUiSourceDirectives({
        files: before,
        uiPackageRoot: uiRoot,
        stablePackagePath,
        stylesheetPath: resolve(webRoot, 'node_modules/.cache/adea-ui-tailwind-sources.css'),
      })
      const nextSources = formatUiSourceDirectives({
        files: next,
        uiPackageRoot: uiRoot,
        stablePackagePath,
        stylesheetPath: resolve(webRoot, 'node_modules/.cache/adea-ui-tailwind-sources.css'),
      })
      if (previousSources === nextSources) return

      generatedFiles = next
      writeIfChanged(
        resolve(webRoot, 'node_modules/.cache/adea-ui-tailwind-sources.css'),
        nextSources
      )
      writeIfChanged(
        resolve(webRoot, 'node_modules/.cache/adea-ui-tailwind-sources.json'),
        `${JSON.stringify(next.map((sourcePath) => relative(uiRoot, sourcePath).replaceAll('\\', '/')).toSorted(), null, 2)}\n`
      )
      const styles = server.moduleGraph.getModulesByFile(resolve(webRoot, 'src/start/globals.css'))
      if (!styles) return
      for (const module of styles) server.moduleGraph.invalidateModule(module)
      return [...styles]
    },
  }
}

export function selectiveUiSourcePlugin(
  webRoot: string,
  options: UiSourcePluginOptions = {}
): Plugin {
  return uiSourcePlugin(webRoot, options)
}
