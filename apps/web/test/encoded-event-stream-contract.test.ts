import { describe, expect, test } from 'bun:test'
import {
  eventStreamFixtures,
  parseSseFrames,
  sseBodyProblems,
  sseFrameProblems,
} from './contracts/event-stream-encoded'

// Pins the encoded event-stream frames the client reads (adea#286 R1/R2, adea#287 A2). The lifecycle
// integration suite runs `sseBodyProblems` on the frames the live route writes.
describe('event stream encoded frames', () => {
  test('each fixture frame is one the client accepts', () => {
    expect(sseBodyProblems(Object.values(eventStreamFixtures).join(''))).toEqual([])
  })

  test('the parser reads ids, events and data and skips heartbeat comments', () => {
    const frames = parseSseFrames(': heartbeat\n\n' + eventStreamFixtures.withheld)
    expect(frames).toEqual([
      { id: 'c2', event: 'workspace.withheld', data: '{"workspaceSequence":7}' },
    ])
  })

  test('an extra key or a serialized tag is a contract break', () => {
    const leaked = 'id: c2\nevent: workspace.withheld\ndata: {"workspaceSequence":7,"_tag":"X"}\n\n'
    expect(sseBodyProblems(leaked)).toEqual(['frame[0] workspace.withheld: unexpected key _tag'])
  })

  test('an unknown frame kind or reason is refused', () => {
    expect(sseFrameProblems({ id: null, event: 'workspace.other', data: '{}' })).toEqual([
      'frame[0] workspace.other: not a frame the client reads',
    ])
    expect(
      sseFrameProblems({ id: 'c', event: 'resync_required', data: '{"reason":"nope"}' })
    ).toEqual(['frame[0] resync_required.reason: not a resync reason'])
  })
})
