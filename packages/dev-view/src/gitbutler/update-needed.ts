// Its own module so the eager sidebar can say it without loading the consent card.

/** The words for a GitButler that is installed but too old for ADEA to use. */
export function gitButlerUpdateNeeded(version: string): string {
  return `GitButler ${version} needs an update`
}
