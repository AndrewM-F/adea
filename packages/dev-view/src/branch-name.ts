/** A git ref as a person reads it: `refs/heads/main` is the branch `main`. */
export function displayBranch(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}
