import type { SandboxGitIndexInput } from '../../../../../../../packages/types/src/sandbox-guest-operations'
import { guestRelativePath, SandboxGuestError } from './guest-bridge'
import type { SbxResult } from './sbx'

export type SandboxGitIndexRequest = SandboxGitIndexInput & Readonly<{ expectedGeneration: number }>

type Receipt = Readonly<{ indexSha: string; headSha?: string }>
type RunGuest = (script: string, args: readonly string[], stdin?: string) => Promise<SbxResult>

// Use the real Git index lock, as the local staged-commit provider does. Git
// operates on a private copy while other Git clients see the lock.
const CHANGE_INDEX = `
set -eu
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0
root=$1 action=$2 expected=$3 expected_head=$4 expected_branch=$5 allowed_common=$6
shift 6
cd -P -- "$root"
[ "$(pwd -P)" = "$root" ] || exit 73
[ "$(git rev-parse --show-toplevel)" = "$root" ] || exit 73
gitdir=$(realpath -e -- "$(git rev-parse --absolute-git-dir)") || exit 73
common=$(realpath -e -- "$(git rev-parse --path-format=absolute --git-common-dir)") || exit 73
if [ -z "$allowed_common" ]; then
  [ "$gitdir" = "\${root%/}/.git" ] && [ "$common" = "$gitdir" ] || exit 73
else
  [ "$common" = "$allowed_common" ] &&
    [ "$(dirname -- "$gitdir")" = "$common/worktrees" ] &&
    [ "$(cat "$gitdir/gitdir")" = "\${root%/}/.git" ] || exit 73
fi
index="$gitdir/index"
lock="$index.lock"
[ ! -L "$index" ] || exit 73
if [ -e "$index" ] && [ ! -f "$index" ]; then exit 73; fi
(umask 077 && set -C && : > "$lock") 2>/dev/null || exit 75
scratch=
cleanup() {
  if [ -n "$lock" ]; then rm -f -- "$lock"; fi
  if [ -n "$scratch" ]; then
    rm -f -- "$scratch/index" "$scratch/index.lock" "$scratch/list"
    rmdir -- "$scratch"
  fi
}
trap cleanup EXIT
scratch=$(mktemp -d -- "$gitdir/.adea-index-XXXXXXXX")
if [ -f "$index" ]; then cp -- "$index" "$scratch/index"; fi
export GIT_INDEX_FILE="$scratch/index"
fingerprint() {
  git -c core.quotepath=off ls-files --stage -z > "$scratch/list" || return 1
  digest=$(sha256sum < "$scratch/list") || return 1
  printf '%s' "\${digest%% *}"
}
head_of() { git rev-parse --verify -q HEAD || printf '%s' unborn; }
branch_of() { git symbolic-ref -q --short HEAD || true; }
before=$(fingerprint) || exit 74
[ "$before" = "$expected" ] || exit 76
[ "$(head_of)" = "$expected_head" ] && [ "$(branch_of)" = "$expected_branch" ] || exit 76
case "$action" in
  stage|unstage)
    for path do
      [ ! -d "$path" ] || [ -L "$path" ] || exit 73
    done
    if [ "$action" = stage ]; then
      git --literal-pathspecs add -A -- "$@" >&2 || exit 74
    elif [ "$expected_head" = unborn ]; then
      git --literal-pathspecs rm --cached -q -- "$@" >&2 || exit 74
    else
      git --literal-pathspecs reset -q "$expected_head" -- "$@" >&2 || exit 74
    fi
    [ "$(head_of)" = "$expected_head" ] && [ "$(branch_of)" = "$expected_branch" ] || exit 76
    ;;
  commit) git commit -q -F - >&2 || exit 74 ;;
  *) exit 74 ;;
esac
after=$(fingerprint) || exit 78
head=$(head_of)
cp -- "$scratch/index" "$lock" || exit 78
if [ -f "$index" ]; then chmod --reference="$index" "$lock" || exit 78; fi
mv -fT -- "$lock" "$index" || exit 78
lock=
printf '%s\\n%s\\n' "$after" "$head"
`

/** What Git, or a hook of the checkout, printed last: the line that says why it refused. */
function refusalReason(stderr: string): string {
  const said = Bun.stripANSI(stderr)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  return said ? said.slice(0, 300) : 'inspect the checkout.'
}

/** The old names of the staged renames among `paths`: `git status` shows a rename as one row. */
async function renamedFrom(run: RunGuest, paths: readonly string[]): Promise<string[]> {
  const listed = await run(
    'cd "$1" && git -c diff.autoRefreshIndex=false diff --cached --name-status -M -z --diff-filter=R HEAD',
    []
  )
  if (listed.exitCode !== 0) return []
  const named = new Set(paths)
  const fields = listed.stdout.split('\0')
  const from: string[] = []
  for (let at = 0; at + 2 < fields.length; at += 3)
    if (named.has(fields[at + 2]!)) from.push(fields[at + 1]!)
  return from
}

export async function changeGuestGitIndex(
  run: RunGuest,
  request: SandboxGitIndexInput,
  allowedCommon: string
): Promise<Receipt> {
  const paths = request.action === 'commit' ? [] : request.paths.map(guestRelativePath)
  if (
    request.action !== 'commit' &&
    (paths.length === 0 ||
      paths.some(
        (path) =>
          path === '.' ||
          path.length > 4096 ||
          path.split('/').some((part) => ['.git', '.adea-prepared'].includes(part.toLowerCase()))
      ))
  )
    throw new SandboxGuestError('path_escape', 'Select individual files in the sandbox checkout.')
  // Unstaging the new name alone would leave the old one staged as deleted.
  if (request.action === 'unstage' && request.expectedHeadSha !== 'unborn')
    paths.push(...(await renamedFrom(run, paths)))
  const result = await run(
    CHANGE_INDEX,
    [
      request.action,
      request.expectedIndexSha,
      request.expectedHeadSha,
      request.expectedHeadRef,
      allowedCommon,
      ...paths,
    ],
    request.action === 'commit' ? request.message : undefined
  )
  if (result.exitCode === 73)
    throw new SandboxGuestError('path_escape', 'The sandbox checkout or Git directory changed.')
  if (result.exitCode === 75)
    throw new SandboxGuestError('invalid_state', 'The Git index is busy. Refresh and retry.')
  if (result.exitCode === 76)
    throw new SandboxGuestError(
      'stale_version',
      'The Git index or branch changed. Refresh Source Control.'
    )
  if (result.exitCode === 74)
    throw new SandboxGuestError(
      'invalid_state',
      `Git refused the change in the sandbox: ${refusalReason(result.stderr)}`
    )
  if (result.exitCode === 78)
    throw new SandboxGuestError(
      'corrupt_state',
      'Git ran in the sandbox, but the index update could not be confirmed. Inspect the checkout before retrying.'
    )
  if (result.exitCode !== 0)
    throw new SandboxGuestError(
      'unavailable',
      'The Git change could not be confirmed. Inspect the checkout before retrying.'
    )
  const [indexSha, headSha] = result.stdout.trimEnd().split('\n')
  if (
    !indexSha ||
    !/^[a-f0-9]{64}$/.test(indexSha) ||
    !headSha ||
    !/^(?:unborn|[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha)
  )
    throw new SandboxGuestError('unavailable', 'The sandbox returned an invalid Git receipt.')
  return { indexSha, ...(headSha === 'unborn' ? {} : { headSha }) }
}
