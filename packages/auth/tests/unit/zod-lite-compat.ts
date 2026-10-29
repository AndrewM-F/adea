import { parse } from '@babel/parser'
import { VISITOR_KEYS, type Node } from '@babel/types'

const isZodSpecifier = (text: string) => text === 'zod' || text.startsWith('zod/')
const id = (node: Node | undefined, name: string) =>
  node?.type === 'Identifier' && node.name === name
const literal = (node: Node | undefined): string | undefined =>
  node?.type === 'StringLiteral'
    ? node.value
    : node?.type === 'TemplateLiteral' && node.expressions.length === 0
      ? (node.quasis[0]?.value.cooked ?? undefined)
      : undefined

const zCall = (node: Node | undefined, member: string) =>
  node?.type === 'CallExpression' &&
  node.callee.type === 'MemberExpression' &&
  !node.callee.computed &&
  id(node.callee.object, 'z') &&
  id(node.callee.property, member)

/** Check the syntax the client zod stand-in supports, failing closed on other uses. */
export function zodCompatibilityProblems(source: string): string[] {
  const file = parse(source, { sourceType: 'module' })
  const parents = new Map<Node, Node>()
  const nodes: Node[] = []
  const walk = (node: Node, parent?: Node) => {
    nodes.push(node)
    if (parent) parents.set(node, parent)
    for (const key of VISITOR_KEYS[node.type] ?? []) {
      const value = (node as unknown as Record<string, unknown>)[key]
      const children = Array.isArray(value) ? value : [value]
      for (const child of children) {
        if (child && typeof child === 'object' && 'type' in child) walk(child as Node, node)
      }
    }
  }
  walk(file)
  const parent = (node: Node) => parents.get(node)
  const problems: string[] = []
  const report = (node: Node, message: string) =>
    problems.push(`line ${node.loc!.start.line}: ${message}`)
  let importName: Node | undefined

  for (const node of nodes) {
    if (node.type === 'ImportDeclaration' && isZodSpecifier(node.source.value)) {
      const binding = node.specifiers[0]
      if (
        node.source.value !== 'zod' ||
        node.specifiers.length !== 1 ||
        binding?.type !== 'ImportDefaultSpecifier' ||
        binding.local.name !== 'z' ||
        importName
      ) {
        report(node, 'zod must be imported once as a default binding named z')
      } else importName = binding.local
    } else if (
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
      node.source &&
      isZodSpecifier(node.source.value)
    ) {
      report(node, 'zod is re-exported')
    } else if (node.type === 'ImportExpression') {
      const specifier = literal(node.source)
      if (specifier === undefined || isZodSpecifier(specifier))
        report(node, 'zod is loaded dynamically')
    } else if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      (node.callee.name === 'require' || node.callee.name === 'import')
    ) {
      const arg = node.arguments[0]
      const specifier = literal(arg)
      if (specifier === undefined || isZodSpecifier(specifier))
        report(node, 'zod is loaded dynamically')
    }
    const value = literal(node)
    if (value !== undefined && isZodSpecifier(value)) {
      const p = parent(node)
      if (
        p?.type !== 'ImportDeclaration' &&
        p?.type !== 'ExportNamedDeclaration' &&
        p?.type !== 'ExportAllDeclaration' &&
        p?.type !== 'ImportExpression' &&
        !(p?.type === 'CallExpression' && p.arguments[0] === node)
      )
        report(node, 'the zod specifier is used as a value')
    }
  }
  if (!importName) return problems

  const references = (scope: Node, name: string) =>
    nodes.filter((node) => {
      if (node.type !== 'Identifier' || node.name !== name) return false
      let ancestor: Node | undefined = node
      while (ancestor && ancestor !== scope) ancestor = parent(ancestor)
      if (!ancestor) return false
      const p = parent(node)
      return (
        !(p?.type === 'MemberExpression' && p.property === node && !p.computed) &&
        !(p?.type === 'ObjectProperty' && p.key === node && !p.computed) &&
        p?.type !== 'ImportDefaultSpecifier'
      )
    })
  if (
    nodes.some(
      (node) =>
        (node.type === 'VariableDeclarator' && id(node.id, 'z')) ||
        ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') &&
          id(node.id ?? undefined, 'z')) ||
        ((node.type === 'FunctionDeclaration' ||
          node.type === 'FunctionExpression' ||
          node.type === 'ArrowFunctionExpression') &&
          node.params.some((param) => id(param, 'z')))
    )
  )
    report(importName, 'z is redeclared, so uses of it cannot be traced')
  const accounted = new Set<Node>()
  for (const reference of references(file, 'z')) {
    const access = parent(reference)
    const call = access && parent(access)
    if (
      access?.type !== 'MemberExpression' ||
      access.computed ||
      access.object !== reference ||
      access.property.type !== 'Identifier' ||
      !['string', 'number', 'object'].includes(access.property.name) ||
      call?.type !== 'CallExpression' ||
      call.callee !== access
    )
      report(reference, 'z is used other than as z.string(), z.number() or z.object({ ... })')
    else accounted.add(call)
  }
  const schemas: Node[] = []
  for (const call of accounted) {
    if (call.type !== 'CallExpression') continue
    if (zCall(call, 'string') || zCall(call, 'number')) {
      const field = parent(call)
      const shape = field && parent(field)
      const outer = shape && parent(shape)
      if (call.arguments.length || call.typeArguments)
        report(call, 'a field takes arguments or type arguments')
      if (
        !(
          field?.type === 'ObjectProperty' &&
          field.value === call &&
          shape?.type === 'ObjectExpression' &&
          zCall(outer, 'object')
        )
      )
        report(call, 'a field is chained, stored or used outside z.object({ ... })')
      continue
    }
    const shape = call.arguments[0]
    if (
      !shape ||
      call.arguments.length !== 1 ||
      shape.type !== 'ObjectExpression' ||
      call.typeArguments
    ) {
      report(call, 'z.object must take exactly one object literal')
      continue
    }
    const fields: string[] = []
    for (const property of shape.properties) {
      const name =
        property.type === 'ObjectProperty' && !property.computed
          ? property.key.type === 'Identifier'
            ? property.key.name
            : property.key.type === 'StringLiteral'
              ? property.key.value
              : undefined
          : undefined
      const value = property.type === 'ObjectProperty' ? property.value : undefined
      const kind = zCall(value, 'string') ? 'string' : zCall(value, 'number') ? 'number' : undefined
      if (name === undefined || kind === undefined)
        report(property, 'a z.object field is not a plain z.string() or z.number()')
      else fields.push(`${name}:${kind}`)
    }
    if (fields.join(',') !== 'token:string,expires_at:number')
      report(
        call,
        `the schema fields are ${fields.join(', ')}; the stand-in is checked for token, expires_at`
      )
    const declaration = parent(call)
    const declarationList = declaration && parent(declaration)
    if (
      declaration?.type === 'VariableDeclarator' &&
      declaration.init === call &&
      declaration.id.type === 'Identifier' &&
      declarationList?.type === 'VariableDeclaration' &&
      declarationList.kind === 'const'
    )
      schemas.push(declaration.id)
    else report(call, 'a schema is not bound directly to a const')
  }
  for (const schema of schemas) {
    if (schema.type !== 'Identifier') continue
    for (const use of references(file, schema.name)) {
      if (use === schema) continue
      const access = parent(use)
      const call = access && parent(access)
      if (
        access?.type !== 'MemberExpression' ||
        access.computed ||
        access.object !== use ||
        !id(access.property, 'safeParse') ||
        call?.type !== 'CallExpression' ||
        call.callee !== access ||
        call.arguments.length !== 1 ||
        call.typeArguments
      ) {
        report(use, `${schema.name} is used other than as ${schema.name}.safeParse(value)`)
        continue
      }
      const declaration = parent(call)
      if (declaration?.type !== 'VariableDeclarator' || declaration.id.type !== 'Identifier') {
        report(call, 'a safeParse result is not bound to a plain variable')
        continue
      }
      const resultName = declaration.id.name
      let scope: Node = declaration
      while (parent(scope) && scope.type !== 'BlockStatement' && scope.type !== 'Program')
        scope = parent(scope)!
      for (const read of references(scope, resultName)) {
        if (read === declaration.id) continue
        const property = parent(read)
        const outer = property && parent(property)
        if (
          !(
            property?.type === 'MemberExpression' &&
            !property.computed &&
            property.object === read &&
            (id(property.property, 'success') || id(property.property, 'data')) &&
            !(outer?.type === 'CallExpression' && outer.callee === property)
          )
        )
          report(read, `${resultName} is read other than as .success or .data`)
      }
    }
  }
  return problems
}
