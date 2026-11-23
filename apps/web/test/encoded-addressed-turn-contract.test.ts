import { describe, expect, test } from 'bun:test'
import {
  addressedTurnCancelResponseProblems,
  addressedTurnClientTyped,
  addressedTurnFixtures,
  addressedTurnPageProblems,
  addressedTurnResponseProblems,
} from './contracts/addressed-turn-encoded'

// Pins the encoded addressed-turn bodies the client decodes (adea#286 R1/R2, adea#287 A2). The
// integration suite (integration/addressed-turn-routes.test.ts) runs the same validators on the bodies
// the live route writes.
describe('addressed-turn encoded contract', () => {
  test('the fixtures are typed with the client types and conform to the contract', () => {
    expect(addressedTurnResponseProblems(addressedTurnClientTyped.created)).toEqual([])
    expect(addressedTurnCancelResponseProblems(addressedTurnClientTyped.cancelled)).toEqual([])
    expect(addressedTurnPageProblems(addressedTurnClientTyped.page)).toEqual([])
  })

  test('the fixtures are the shapes the client types describe', () => {
    expect(addressedTurnResponseProblems(addressedTurnFixtures.created)).toEqual([])
    expect(addressedTurnCancelResponseProblems(addressedTurnFixtures.cancelled)).toEqual([])
    expect(addressedTurnPageProblems(addressedTurnFixtures.page)).toEqual([])
  })

  test('an extra key, such as a serialized Effect tag, is a contract break', () => {
    const leaked = {
      ...addressedTurnFixtures.created,
      turn: { ...addressedTurnFixtures.created.turn, _tag: 'WorkspaceRouteCommandFailed' },
    }
    expect(addressedTurnResponseProblems(leaked)).toEqual(['response.turn: unexpected keys _tag'])
  })

  test('a missing key or a wrong primitive is a contract break', () => {
    const { leadTurnIntentId: _omitted, ...withoutIntent } = addressedTurnFixtures.created.turn
    expect(
      addressedTurnResponseProblems({ ...addressedTurnFixtures.created, turn: withoutIntent })
    ).toEqual(['response.turn: missing keys leadTurnIntentId'])
    expect(
      addressedTurnResponseProblems({
        ...addressedTurnFixtures.created,
        turn: { ...addressedTurnFixtures.created.turn, dispatchRevision: '1' },
      })
    ).toEqual(['response.turn.dispatchRevision: not a number'])
  })

  test('the states and dispatch values are the closed sets the client declares', () => {
    expect(
      addressedTurnResponseProblems({
        ...addressedTurnFixtures.created,
        turn: { ...addressedTurnFixtures.created.turn, state: 'pending' },
      })
    ).toEqual(['response.turn.state: not a turn state'])
    expect(
      addressedTurnResponseProblems({ ...addressedTurnFixtures.created, dispatch: 'queued' })
    ).toEqual(['response.dispatch: not admitted or not_lead'])
  })
})
