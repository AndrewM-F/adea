import { expect, test } from 'bun:test'
import { scopeAppStylesheet } from '../../src/app-stylesheet'

test('opaque braces and comments preserve the boundaries of nested scoped rules', () => {
  const css = String.raw`@media print{/**/.a{content:"}";/* { */--x:\};width:calc(1/2)}.b{color:red}}@font-face{font-family:b}`
  expect(scopeAppStylesheet(css, 'print', '/print.css', true)).toBe(
    String.raw`@media print{@scope ([data-adea-app="print"]){.a{content:"}";/* { */--x:\};width:calc(1/2)}.b{color:red}}}` +
      '\n@font-face{font-family:b}'
  )
})
