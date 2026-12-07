import { describe, expect, test } from 'bun:test'

import { isPathInside, relativeInside, samePath } from '../shell/src/path-contains'

describe('isPathInside', () => {
  test('Windows: separators, case and drives', () => {
    expect(isPathInside('C:\\code\\proj', 'C:\\code\\proj\\src', 'win32')).toBe(true)
    expect(isPathInside('C:\\code\\proj', 'c:/CODE/proj/src', 'win32')).toBe(true)
    expect(isPathInside('C:\\code\\proj', 'C:\\code\\adea-worktrees\\proj', 'win32')).toBe(false)
    expect(isPathInside('C:\\code\\proj', 'C:\\code', 'win32')).toBe(false)
    expect(isPathInside('C:\\code\\proj', 'C:\\code\\proj\\..name', 'win32')).toBe(true)
    expect(isPathInside('C:\\code\\proj', 'D:\\code\\proj', 'win32')).toBe(false)
    expect(isPathInside('C:\\', 'C:\\code', 'win32')).toBe(true)
    expect(relativeInside('C:\\code', 'C:\\code\\a\\b', 'win32')).toBe('a\\b')
    expect(samePath('C:\\Code\\', 'c:\\code', 'win32')).toBe(true)
  })

  test('POSIX: case-sensitive, `..name` is a child', () => {
    expect(isPathInside('/code/proj', '/code/proj/src', 'linux')).toBe(true)
    expect(isPathInside('/code/proj', '/code/Proj/src', 'linux')).toBe(false)
    expect(isPathInside('/code/proj', '/code/adea-worktrees/proj', 'linux')).toBe(false)
    expect(isPathInside('/code/proj', '/code/proj/..name', 'linux')).toBe(true)
    expect(isPathInside('/', '/code', 'darwin')).toBe(true)
    expect(samePath('/code/', '/code', 'linux')).toBe(true)
  })
})
