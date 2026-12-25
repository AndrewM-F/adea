/**
 * Keeps the command of a create until its outcome is known. A create whose answer was lost may
 * already have happened: trying the same thing again has to send the same command, which the server
 * answers with the one it made. A fresh key would make a second one. A refused command is kept too:
 * it made nothing under its key, and what a run did before the refused step is not done twice.
 */
export function createRetainedCommands<Command>(make: (prefix: string) => Command) {
  const kept = new Map<string, Command>()
  return async <Result>(
    prefix: string,
    content: unknown,
    run: (command: Command) => Promise<Result>
  ): Promise<Result> => {
    const signature = JSON.stringify([prefix, content])
    const command = kept.get(signature) ?? make(prefix)
    kept.set(signature, command)
    const result = await run(command)
    // Known to be made: the same words again are another one.
    kept.delete(signature)
    return result
  }
}
