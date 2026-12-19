// What a turn hands the Pi host: a session-keeping host gets the agent's identity and memory as
// instructions; an older host gets them in the prompt with as much recent history as fits.
import { describe, expect, test } from 'bun:test'

import {
  composeAgentInstructions,
  composeTurnPrompt,
  TURN_HISTORY_MAX_CHARS,
  TURN_HISTORY_MESSAGE_MAX_CHARS,
} from '../shell/src/local-agent/turn-prompt'

describe('composing a turn prompt', () => {
  test('keeps the newest history within its budget and says what it left out', () => {
    const long = 'x'.repeat(TURN_HISTORY_MESSAGE_MAX_CHARS + 50)
    const history = Array.from({ length: 40 }, (_, index) => ({
      author: index % 2 ? ('agent' as const) : ('person' as const),
      text: index === 39 ? `newest ${long}` : `message ${index} ${'y'.repeat(1_000)}`,
    }))
    const prompt = composeTurnPrompt({
      agent: { name: 'Octy', roleSummary: null, isLead: true },
      conversationTitle: 'Long',
      memory: [],
      history,
      message: 'next',
    })
    expect(prompt).toContain('newest x')
    expect(prompt).toContain('…')
    expect(prompt).not.toContain('message 0 ')
    expect(prompt).toMatch(/\d+ earlier messages not shown/)
    expect(prompt.length).toBeLessThan(TURN_HISTORY_MAX_CHARS + 1_000)
    expect(prompt.endsWith('\n\nnext')).toBe(true)
  })
})

describe('composing agent instructions', () => {
  test('a named agent gets its identity and memory; the lead without memory gets none', () => {
    const ada = composeAgentInstructions({
      agent: { name: 'Ada', roleSummary: 'Reviews pull requests.', isLead: false },
      memory: ['Prefers tea.'],
    })
    expect(ada).toContain('You are Ada')
    expect(ada).toContain('Reviews pull requests.')
    expect(ada).toContain('Prefers tea.')
    expect(
      composeAgentInstructions({
        agent: { name: 'Octy', roleSummary: null, isLead: true },
        memory: [],
      })
    ).toBeUndefined()
  })

  test("an agent's instructions and skills fit beside its memory, under the host's limit", () => {
    const instructions = composeAgentInstructions({
      agent: {
        name: 'Researcher',
        roleSummary: 'Finds sources.',
        isLead: false,
        instructions: 'Cite every source.',
        skills: [
          { name: 'GitLab review', description: 'Reviews MRs', body: 'r'.repeat(5_000) },
          { name: 'Release notes', body: 'Group changes by area.' },
        ],
      },
      memory: Array.from({ length: 20 }, (_, index) => `fact ${index} ${'m'.repeat(900)}`),
    })!
    expect(instructions).toContain("The person's standing instructions for Researcher:")
    expect(instructions).toContain('Cite every source.')
    expect(instructions).toContain('## GitLab review (Reviews MRs)')
    expect(instructions).toContain('Group changes by area.')
    expect(instructions).toContain('more not shown')
    // A Pi host takes at most 12,000 characters of a conversation's instructions.
    expect(instructions.length).toBeLessThan(12_000)
  })
})
