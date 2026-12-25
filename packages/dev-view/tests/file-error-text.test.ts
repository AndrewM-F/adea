import { expect, test } from 'bun:test'
import { fileErrorText } from '../src/files/worktree-context'

const reply = (code: string, message: string) => ({ ok: false, error: { code, message } })

test('a refused file operation is told in words, without its error code', () => {
  expect(
    fileErrorText(reply('not_found', 'parent directory does not exist inside the worktree'))
  ).toBe('The folder this file was in is gone. It was moved or deleted.')
  expect(fileErrorText(reply('not_found', 'path does not exist inside the worktree'))).toBe(
    'It is no longer there. It was moved or deleted.'
  )
  expect(
    fileErrorText(reply('unauthorized_root', 'worktree canonical root is not a real directory'))
  ).toBe('The folder of these files is gone. It was moved or deleted.')
  expect(
    fileErrorText(
      reply('file_changed', 'file identity changed on disk (mtimeNs); no write performed')
    )
  ).toBe('It changed on disk, so nothing was done.')
  expect(
    fileErrorText(reply('symlink_rejected', 'symlink components are refused inside the worktree'))
  ).toBe('This is a link. Links cannot be opened, copied or renamed here.')
  expect(
    fileErrorText(reply('symlink_rejected', 'refusing to descend through symlink lib/current'))
  ).toBe('It holds a link, lib/current. Links cannot be opened, copied or renamed here.')
  expect(fileErrorText(reply('timeout', 'the search took too long'))).toBe(
    'The search took too long'
  )
  expect(fileErrorText(new Error('lost'))).toBe('Something went wrong. Try again.')
})
