/*
 * The syntax roles VS Code themes colour that the JavaScript grammar does not
 * tag apart: parameters, declared fields and method names.
 *
 * `@lezer/javascript` tags every binding `definition(variableName)` and every
 * key `definition(propertyName)`, so a parameter reads like a local and a class
 * field like an object key. VS Code's TypeScript grammar scopes them
 * `variable.parameter` and `variable.object.property`, and most themes give
 * parameters a colour of their own (Dracula's orange, GitHub's orange). These
 * tags are subtags, so a highlighter that knows nothing of them falls back to
 * the parent role.
 */
import { LRLanguage, LanguageSupport } from '@codemirror/language'
import { Tag, styleTags, tags as t } from '@lezer/highlight'

/** A function or method parameter: `variable.parameter`. */
export const parameterName = Tag.define(t.variableName)

/** A declared class or interface field: `variable.object.property`. */
export const fieldName = Tag.define(t.propertyName)

const javascriptRoleTags = styleTags({
  'ParamList/VariableDefinition ParamList/ObjectPattern/PatternProperty/VariableDefinition ParamList/ArrayPattern/VariableDefinition':
    parameterName,
  'PropertyDeclaration/PropertyDefinition PropertyDeclaration/PrivatePropertyDefinition PropertyType/PropertyDefinition':
    fieldName,
  'MethodDeclaration/PropertyDefinition MethodType/PropertyDefinition': t.function(
    t.definition(t.propertyName)
  ),
})

/** The JavaScript or TypeScript support with the role tags above layered over its grammar. */
export function withRoleTags(support: LanguageSupport): LanguageSupport {
  const { language } = support
  if (!(language instanceof LRLanguage)) return support
  return new LanguageSupport(language.configure({ props: [javascriptRoleTags] }), support.support)
}
