import { describe, expect, test } from 'bun:test'

import type { ResourceMetric, ResourceSnapshot } from '@adea-ai/types/dev-runtime'

import {
  applyResourceSnapshot,
  MAX_METRIC_POINTS_PER_OWNER,
  METRIC_HISTORY_WINDOW_MS,
  resourceSnapshotRequest,
} from '../src/resources/resources-metrics'

const iso = (at: number) => new Date(at).toISOString()

function metric(ownerId: string, at: number, residentBytes = 1024): ResourceMetric {
  return {
    ownerId,
    processRecordId: ownerId,
    generation: 1,
    residentBytes: String(residentBytes),
    observedAt: iso(at),
    confidence: 'measured',
  }
}

function snapshot(
  metrics: readonly ResourceMetric[],
  overrides: Partial<ResourceSnapshot> = {}
): ResourceSnapshot {
  return {
    processes: [],
    ports: [],
    metrics,
    retainedData: [],
    metricsEpoch: 'epoch-1',
    observedAt: iso(10_000),
    ...overrides,
  }
}

describe('resource snapshot delta requests', () => {
  test('reads full until metrics exist, then asks from the newest point with the host epoch', () => {
    expect(resourceSnapshotRequest(undefined)).toEqual({ body: {} })
    expect(resourceSnapshotRequest(snapshot([]))).toEqual({ body: {} })
    const newest = iso(2_000)
    expect(resourceSnapshotRequest(snapshot([metric('p1', 1_000), metric('p1', 2_000)]))).toEqual({
      body: { metricsSince: newest, metricsEpoch: 'epoch-1' },
      since: newest,
    })
    expect(
      resourceSnapshotRequest(snapshot([metric('p1', 2_000)], { metricsEpoch: undefined }))
    ).toEqual({ body: { metricsSince: newest, metricsEpoch: 'bootstrap' }, since: newest })
  })
})

describe('resource snapshot metric merge', () => {
  test('replaces the inclusive cursor suffix without duplicating the boundary point', () => {
    const previous = snapshot([metric('p1', 0), metric('p2', 500), metric('p1', 1_000)])
    const request = resourceSnapshotRequest(previous)
    const incoming = snapshot(
      [metric('p1', 1_000), metric('p1', 2_000), metric('p2', 2_000), metric('p1', 3_000)],
      { observedAt: iso(3_100) }
    )
    const merged = applyResourceSnapshot(previous, incoming, request)
    expect(merged.metrics).toEqual([
      metric('p1', 0),
      metric('p2', 500),
      metric('p1', 1_000),
      metric('p1', 2_000),
      metric('p2', 2_000),
      metric('p1', 3_000),
    ])
    expect(merged.observedAt).toBe(iso(3_100))
    expect(merged.metricsEpoch).toBe('epoch-1')
  })

  test('an empty delta keeps the history while adopting fresh non-metric fields', () => {
    const previous = snapshot([metric('p1', 1_000), metric('p1', 2_000)])
    const request = resourceSnapshotRequest(previous)
    const incoming = snapshot([], { observedAt: iso(9_000) })
    const merged = applyResourceSnapshot(previous, incoming, request)
    expect(merged.metrics).toEqual(previous.metrics)
    expect(merged.observedAt).toBe(iso(9_000))
  })

  test('evicts the oldest point at the 720-point owner cap', () => {
    const points = Array.from({ length: MAX_METRIC_POINTS_PER_OWNER }, (_, index) =>
      metric('p1', index * 1_000, index)
    )
    const previous = snapshot(points)
    const request = resourceSnapshotRequest(previous)
    const incoming = snapshot([points.at(-1)!, metric('p1', 720_000, 720)])
    const merged = applyResourceSnapshot(previous, incoming, request)
    expect(merged.metrics).toHaveLength(MAX_METRIC_POINTS_PER_OWNER)
    expect(merged.metrics[0]).toEqual(points[1])
    expect(merged.metrics.at(-1)).toEqual(metric('p1', 720_000, 720))
  })

  test('prunes the 24-hour window on a touched owner like the host', () => {
    const window = METRIC_HISTORY_WINDOW_MS
    const previous = snapshot([metric('p1', 0), metric('p1', window)])
    const request = resourceSnapshotRequest(previous)
    const incoming = snapshot([metric('p1', window), metric('p1', window + 1_000)])
    const merged = applyResourceSnapshot(previous, incoming, request)
    expect(merged.metrics).toEqual([metric('p1', window), metric('p1', window + 1_000)])
  })

  test('drops expired owners when a new owner appears and keeps the new owner point', () => {
    const window = METRIC_HISTORY_WINDOW_MS
    const previous = snapshot([metric('p-old', 1_000), metric('p-keep', window)])
    const request = resourceSnapshotRequest(previous)
    const incoming = snapshot([metric('p-keep', window), metric('p-new', window + 5_000)])
    const merged = applyResourceSnapshot(previous, incoming, request)
    expect(merged.metrics).toEqual([metric('p-keep', window), metric('p-new', window + 5_000)])
  })

  test('replaces history on an epoch change or a full reply to a delta request', () => {
    const previous = snapshot([metric('p1', 1_000), metric('p1', 2_000)])
    const request = resourceSnapshotRequest(previous)
    const restarted = snapshot([metric('p1', 2_500)], { metricsEpoch: 'epoch-2' })
    expect(applyResourceSnapshot(previous, restarted, request).metrics).toEqual(restarted.metrics)
    // An older host ignores the delta fields and replies with the full listing.
    const fullReply = snapshot([metric('p1', 1_000), metric('p1', 2_000), metric('p1', 3_000)])
    expect(applyResourceSnapshot(previous, fullReply, request).metrics).toEqual(fullReply.metrics)
  })

  test('orders an out-of-order delta into the host sequence', () => {
    const previous = snapshot([metric('p1', 1_000), metric('p1', 2_000)])
    const request = resourceSnapshotRequest(previous)
    const incoming = snapshot([metric('p1', 4_000), metric('p1', 2_000), metric('p1', 3_000)])
    const merged = applyResourceSnapshot(previous, incoming, request)
    expect(merged.metrics.map((point) => point.observedAt)).toEqual([
      iso(1_000),
      iso(2_000),
      iso(3_000),
      iso(4_000),
    ])
  })
})
