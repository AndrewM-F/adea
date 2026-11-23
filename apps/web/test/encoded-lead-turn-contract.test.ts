import { describe, expect, test } from 'bun:test'
import {
  channelLeadTurnResponseProblems,
  channelLeadTurnsResponseProblems,
  leadTurnClientTyped,
  leadTurnFixtures,
  leadTurnResponseProblems,
} from './contracts/lead-turn-encoded'

// Pins the encoded lead-turn read bodies the client decodes (adea#286 R1/R2, adea#287 A2).
describe('lead-turn encoded contract', () => {
  test('the read fixtures are the shapes the client types describe', () => {
    expect(leadTurnResponseProblems(leadTurnFixtures.status)).toEqual([])
    expect(leadTurnResponseProblems(leadTurnFixtures.refusedStatus)).toEqual([])
    expect(channelLeadTurnResponseProblems(leadTurnFixtures.channelLatestNone)).toEqual([])
    expect(channelLeadTurnsResponseProblems(leadTurnFixtures.channelRecent)).toEqual([])
  })

  test('the fixtures are typed with the client types and conform to the contract', () => {
    expect(leadTurnResponseProblems(leadTurnClientTyped.status)).toEqual([])
    expect(leadTurnResponseProblems(leadTurnClientTyped.refusedStatus)).toEqual([])
    expect(channelLeadTurnResponseProblems(leadTurnClientTyped.channelLatestNone)).toEqual([])
    expect(channelLeadTurnsResponseProblems(leadTurnClientTyped.channelRecent)).toEqual([])
  })

  test('a serialized Effect class or Cause is a contract break', () => {
    expect(
      leadTurnResponseProblems({
        leadTurn: { ...leadTurnFixtures.status.leadTurn, _tag: 'WorkspaceRouteCommandFailed' },
      })
    ).toEqual(['response.leadTurn: unexpected key _tag'])
  })

  test('the schema version and the closed sets are checked', () => {
    expect(
      leadTurnResponseProblems({
        leadTurn: { ...leadTurnFixtures.status.leadTurn, schemaVersion: 'adea-lead-turn/v2' },
      })
    ).toEqual(['response.leadTurn.schemaVersion: not adea-lead-turn/v1'])
    expect(
      leadTurnResponseProblems({
        leadTurn: { ...leadTurnFixtures.status.leadTurn, state: 'paused' },
      })
    ).toEqual(['response.leadTurn.state: not a lead turn state'])
    expect(
      leadTurnResponseProblems({
        leadTurn: { ...leadTurnFixtures.status.leadTurn, reasonCode: 'SOMETHING' },
      })
    ).toEqual(['response.leadTurn.reasonCode: not a reason code'])
  })
})
