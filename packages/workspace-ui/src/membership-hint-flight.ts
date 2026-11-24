/** Per mounted controller. Only overlapping reads share work; settled hints are not retained. */
export function createMembershipHintFlight() {
  let scope: { workspaceId: string; userId: string; pending?: Promise<boolean> } | undefined

  return {
    clear() {
      scope = undefined
    },
    select(workspaceId: string, userId: string) {
      if (!scope || scope.workspaceId !== workspaceId || scope.userId !== userId) {
        scope = { workspaceId, userId }
      }
      const selected = scope
      return async (read: () => Promise<boolean>) => {
        if (scope !== selected) return false
        if (!selected.pending) {
          const pending = Promise.resolve().then(() => (scope === selected ? read() : false))
          selected.pending = pending
          const clear = () => {
            if (selected.pending === pending) delete selected.pending
          }
          void pending.then(clear, clear)
        }
        return (await selected.pending) && scope === selected
      }
    },
  }
}
