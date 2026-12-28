import { expect, test } from 'bun:test'
import { desktopPreloadResolver } from './desktop-preload-dependencies.ts'

const resolve = desktopPreloadResolver(
  new Map([
    ['workspace.js', ['nav.js', 'style.css']],
    ['nav.js', ['shared.js']],
    ['shared.js', ['nav.js']],
    ['dialog.js', ['shared.js', 'focus.js']],
  ])
)
const hints = ['dialog.js', 'shared.js', 'style.css', 'nav.js', 'focus.js']

test('desktop startup removes only the importing module’s static JS closure', () => {
  expect(resolve('dialog.js', hints, { hostId: 'workspace.js', hostType: 'js' })).toEqual([
    'dialog.js',
    'style.css',
    'focus.js',
  ])
  expect(resolve('nav.js', hints, { hostId: 'workspace.js', hostType: 'js' })).toContain('nav.js')
})

test('unrelated importers and HTML keep every first-use hint in order', () => {
  expect(resolve('dialog.js', hints, { hostId: 'other.js', hostType: 'js' })).toEqual(hints)
  expect(resolve('dialog.js', hints, { hostId: 'index.html', hostType: 'html' })).toEqual(hints)
})

test('a second known host still needs dependencies used by a different importer', () => {
  expect(
    resolve('workspace.js', ['workspace.js', 'nav.js', 'shared.js', 'focus.js'], {
      hostId: 'dialog.js',
      hostType: 'js',
    })
  ).toEqual(['workspace.js'])
  expect(resolve('dialog.js', hints, { hostId: 'shared.js', hostType: 'js' })).toEqual([
    'dialog.js',
    'style.css',
    'focus.js',
  ])
})
