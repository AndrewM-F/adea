/** Far longer than a slow forge takes: past it the read is taken to be lost. */
const HOME_READ_LIMIT_MS = 2 * 60_000

/**
 * One of Home's reads, asked for again and again. While it is under way it is not asked twice; one
 * that has not answered within {@link HOME_READ_LIMIT_MS} no longer holds the next, and each read
 * still unanswered doubles the wait before another, so a shell that stopped answering is not left
 * with a pile of them. `run` gets the read's number: a late answer still counts when it is newer
 * than what is shown.
 */
export function createHomeRead(run: (turn: number) => Promise<unknown>): () => Promise<void> {
  let turns = 0
  let unanswered = 0
  let underWay: Promise<void> | undefined
  return () => {
    if (underWay) return underWay
    const limit = HOME_READ_LIMIT_MS * 2 ** Math.min(unanswered, 4)
    turns += 1
    unanswered += 1
    const turn = turns
    underWay = new Promise<void>((resolve) => {
      const waited = setTimeout(resolve, limit)
      const answered = () => {
        unanswered -= 1
        clearTimeout(waited)
        resolve()
      }
      run(turn).then(answered, answered)
    }).then(() => {
      underWay = undefined
    })
    return underWay
  }
}
