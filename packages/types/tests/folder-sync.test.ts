import { expect, test } from 'bun:test'

import {
  folderSyncPath,
  parseFolderSyncEntry,
  parseFolderSyncPeerRequest,
} from '../src/folder-sync'

const pairId = '00000000-0000-4000-8000-000000000001'
const hash = 'a'.repeat(64)

test('refuses every name a filesystem reads as the git folder', () => {
  for (const name of [
    '.git',
    '.GIT',
    '.git.',
    '.git...',
    '.git ',
    'git~1',
    '.git:x',
    '.g\u200cit',
  ]) {
    for (const path of [name, `${name}/config`, `a/${name}/config`]) {
      expect(folderSyncPath(path)).toBeUndefined()
      expect(parseFolderSyncEntry({ p: path, s: 1, h: hash })).toBeUndefined()
      expect(
        parseFolderSyncPeerRequest('peer.sync.delete', { pairId, path, base: hash })
      ).toBeUndefined()
    }
  }
})

test('refuses the current and parent folder with trailing dots or spaces', () => {
  for (const name of ['.', '..', '. ', '.. ', '...', '.. .'])
    for (const path of [name, `${name}/a`, `a/${name}/b`])
      expect(folderSyncPath(path)).toBeUndefined()
  for (const path of ['..a', '.a/b', 'a..', 'a. /b']) expect(folderSyncPath(path)).toBe(path)
})

test('keeps names that only resemble the git folder', () => {
  for (const path of ['.gitignore', '.gitattributes', '.github/a.yml', 'x.git/a', 'git/a', 'git~2'])
    expect(folderSyncPath(path)).toBe(path)
})
