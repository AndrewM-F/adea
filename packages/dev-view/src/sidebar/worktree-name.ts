/*
 * A suggested branch name for the New worktree popover: short, readable and unused in the project.
 * Pure: the caller supplies the names already taken and, in tests, the random source.
 */

const ADJECTIVES = [
  'amber',
  'brisk',
  'calm',
  'clever',
  'eager',
  'gentle',
  'lucky',
  'mellow',
  'nimble',
  'quiet',
  'rapid',
  'steady',
  'sunny',
  'swift',
  'tidy',
  'vivid',
] as const

const NOUNS = [
  'badger',
  'comet',
  'falcon',
  'harbor',
  'lantern',
  'maple',
  'meadow',
  'otter',
  'pebble',
  'river',
  'robin',
  'spruce',
  'summit',
  'thistle',
  'willow',
  'zephyr',
] as const

/**
 * `adjective-noun`, retried until it is not in `taken` (compared without a `refs/heads/` prefix);
 * after a few collisions a number is appended so the result is always new.
 */
export function suggestWorktreeName(
  taken: Iterable<string> = [],
  random: () => number = Math.random
): string {
  const used = new Set([...taken].map((name) => name.replace(/^refs\/heads\//, '')))
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length) % list.length]!
  let name = `${pick(ADJECTIVES)}-${pick(NOUNS)}`
  for (let attempt = 0; used.has(name) && attempt < 8; attempt += 1)
    name = `${pick(ADJECTIVES)}-${pick(NOUNS)}`
  if (!used.has(name)) return name
  let suffix = 2
  while (used.has(`${name}-${suffix}`)) suffix += 1
  return `${name}-${suffix}`
}
