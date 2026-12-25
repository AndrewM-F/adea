/**
 * Whether `git check-ref-format` allows this as a branch name (`fix/#123`, `deps/@types/node`,
 * `añadir`), with no refs/ prefix. What git forbids is also all of its revision and refspec
 * syntax, so an accepted name can stand in `refs/heads/<name>` anywhere.
 */
export function isBranchName(ref: string): boolean {
  return (
    ref.length > 0 &&
    ref.length <= 255 &&
    ref !== '@' &&
    !ref.startsWith('-') &&
    !ref.startsWith('refs/') &&
    // oxlint-disable-next-line no-control-regex -- git refuses control characters in a ref
    !/[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\.$/.test(ref) &&
    ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  )
}
