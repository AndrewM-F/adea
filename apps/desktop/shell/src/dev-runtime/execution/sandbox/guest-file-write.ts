import { createHash } from 'node:crypto'

import type {
  FileIdentity,
  FileWriteResult,
} from '../../../../../../../packages/types/src/dev-runtime'
import { decodeDevStreamRelayBase64 } from '../../../../../../../packages/types/src/dev-runtime-video'
import { SANDBOX_FILE_SAVE_MAX_BYTES } from '../../../../../../../packages/types/src/sandbox-guest-operations'
import { analyzeBytes, applyEolPolicy } from '../../files/content-analysis'
import {
  ENTER_GUEST_DIRECTORY,
  guestFilePath,
  guestRelativePath,
  parseGuestFileFacts,
  SandboxGuestError,
  workspacePath,
} from './guest-bridge'
import type { SbxResult } from './sbx'

export type SandboxFileSave = Readonly<{
  expectedGeneration: number
  worktreeId: string
  path: string
  expectedIdentity: FileIdentity
  contentBase64: string
  eolPolicy: 'preserve' | 'lf' | 'crlf'
}>

// Work from the physically opened parent. Flock serializes Adea saves in
// that directory. The target is rechecked after writing and syncing a temp
// file and before renaming over the old entry.
const WRITE = [
  'export LC_ALL=C',
  ENTER_GUEST_DIRECTORY,
  '{ [ "$2" = . ] || [ "$directory" = "${root%/}/$2" ] || exit 73; }',
  'exec 9< .',
  'flock -x -w 2 9 || exit 75',
  'file="./$3"',
  'expected="$4"',
  "facts() { find -L \"$1\" -maxdepth 0 -printf '%D\\t%i\\t%s\\t%T@\\n' | sed -E 's/(\\.[0-9]{9})[0-9]+$/\\1/'; }",
  'same() { [ "$(facts "$1")" = "$expected" ]; }',
  '{ [ ! -L "$file" ] || exit 73; }',
  '{ [ -f "$file" ] || exit 76; }',
  'exec 3< "$file"',
  'opened=$(readlink -n /proc/self/fd/3 && printf .)',
  '{ [ "$opened" = "${directory%/}/$3." ] || exit 73; }',
  '{ [ -f /proc/self/fd/3 ] && same /proc/self/fd/3 || exit 76; }',
  'old=$(head -c 32769 <&3 | sha256sum)',
  '{ [ "${old%% *}" = "$5" ] || exit 76; }',
  'tmp=$(mktemp .adea-save-XXXXXXXX)',
  'trap \'rm -f -- "$tmp"\' EXIT',
  'exec 4<> "$tmp"',
  'temp_opened=$(readlink -n /proc/self/fd/4 && printf .)',
  '{ [ "$temp_opened" = "${directory%/}/$tmp." ] && [ -f /proc/self/fd/4 ] || exit 73; }',
  'base64 -d >&4',
  'new=$(head -c 32769 /proc/self/fd/4 | sha256sum)',
  '{ [ "${new%% *}" = "$6" ] || exit 77; }',
  'mode=$(stat -Lc %a /proc/self/fd/3)',
  'case "$mode" in [0-7][0-7][0-7][0-7]) mode=${mode#?} ;; esac',
  'chmod "$mode" /proc/self/fd/4',
  'sync /proc/self/fd/4',
  'current=$(pwd -P && printf .)',
  'current=${current%??}',
  '{ [ "$current" = "$directory" ] || exit 73; }',
  'old=$(head -c 32769 /proc/self/fd/3 | sha256sum)',
  '{ [ "${old%% *}" = "$5" ] && [ ! -L "$file" ] && [ -f "$file" ] && same "$file" || exit 76; }',
  '{ [ "$(readlink -n /proc/self/fd/4 && printf .)" = "$temp_opened" ] || exit 73; }',
  'mv -fT -- "$tmp" "$file"',
  'facts /proc/self/fd/4',
].join(' && ')

type WriteGuest = (script: string, args: readonly string[], stdin: string) => Promise<SbxResult>

function findFacts(identity: FileIdentity): string {
  const { device, inode, mtimeNs, size } = identity
  const ns = BigInt(mtimeNs)
  const seconds = ns / 1_000_000_000n
  const fraction = String(ns % 1_000_000_000n).padStart(9, '0')
  return [device, inode, size, `${seconds}.${fraction}`].join('\t')
}

export async function saveGuestFile(
  run: WriteGuest,
  request: SandboxFileSave,
  observedAt: string
): Promise<FileWriteResult> {
  const relativePath = guestRelativePath(request.path)
  if (
    relativePath === '.' ||
    relativePath
      .split('/')
      .some((entry) => ['.git', '.adea-prepared'].includes(entry.toLowerCase()))
  )
    throw new SandboxGuestError('path_escape', 'Choose a workspace file outside Git metadata.')
  const expected = request.expectedIdentity
  if (!expected.device || !expected.inode || !expected.contentSha256)
    throw new SandboxGuestError('file_changed', 'Reload the file before saving it in the sandbox.')
  if (BigInt(expected.size) > BigInt(SANDBOX_FILE_SAVE_MAX_BYTES))
    throw new SandboxGuestError('limit_exceeded', 'Save at most 32 KiB in the sandbox.')
  let bytes: Uint8Array
  try {
    bytes =
      request.contentBase64 === ''
        ? new Uint8Array()
        : decodeDevStreamRelayBase64(request.contentBase64, SANDBOX_FILE_SAVE_MAX_BYTES)
  } catch {
    throw new SandboxGuestError('invalid_state', 'Expected bounded base64 text content.')
  }
  if (analyzeBytes(bytes).encoding !== 'utf8')
    throw new SandboxGuestError('invalid_state', 'Only text files can be saved in the sandbox.')
  const content = applyEolPolicy(bytes, request.eolPolicy)
  if (content.byteLength > SANDBOX_FILE_SAVE_MAX_BYTES)
    throw new SandboxGuestError('limit_exceeded', 'Save at most 32 KiB in the sandbox.')
  const { parent, name } = guestFilePath(relativePath)
  const digest = createHash('sha256').update(content).digest('hex')
  const result = await run(
    WRITE,
    [parent, name, findFacts(expected), expected.contentSha256, digest],
    Buffer.from(content).toString('base64')
  )
  if (result.exitCode === 73)
    throw new SandboxGuestError('path_escape', 'The file moved outside its sandbox checkout.')
  if (result.exitCode === 76)
    throw new SandboxGuestError('file_changed', 'The file changed in the sandbox. Reload it.')
  if (result.exitCode !== 0)
    throw new SandboxGuestError('unavailable', 'The sandbox could not confirm the save.')
  const identity = parseGuestFileFacts(result.stdout.trim())
  return {
    entry: {
      path: workspacePath(request.worktreeId, relativePath),
      identity: { ...identity, contentSha256: digest },
      kind: 'file',
      size: identity.size,
      observedAt,
    },
    previousIdentity: expected,
    atomic: true,
  }
}
