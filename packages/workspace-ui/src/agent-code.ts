/** The four-character code shown beside an Agent's name, so same-named Agents read apart. */
export function agentCode(agentId: string) {
  return agentId.replaceAll('-', '').slice(0, 4)
}

/** Each Agent's label, with its code after a label another Agent in the list also has. */
export function agentLabels<Agent extends { id: string }>(
  agents: readonly Agent[],
  labelOf: (agent: Agent) => string
): readonly string[] {
  const labels = agents.map(labelOf)
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return agents.map(({ id }, index) => {
    const label = labels[index]!
    return counts.get(label) === 1 ? label : `${label} · ${agentCode(id)}`
  })
}
