import { describe, expect, test } from 'bun:test'
import { parseProcNetTcp } from './linux-proc-ports'

describe('parseProcNetTcp', () => {
  test('extracts listening IPv4 loopback and wildcard ports and ignores non-local or non-listening sockets', () => {
    const sample = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 00000000 100 0 0 10 0',
      '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 23456 1 00000000 100 0 0 10 0',
      '   2: 2704A8C0:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 34567 1 00000000 100 0 0 10 0',
      '   3: 0100007F:1436 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 45678 1 00000000 100 0 0 10 0',
    ].join('\n')

    const parsed = parseProcNetTcp(sample, 'ipv4')
    expect(parsed.get('12345')).toEqual([5173])
    expect(parsed.get('23456')).toEqual([3000])
    expect(parsed.has('34567')).toBe(false)
    expect(parsed.has('45678')).toBe(false)
  })

  test('extracts listening IPv6 loopback, wildcard, and IPv4-mapped loopback ports', () => {
    const sample = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555 1 00000000 100 0 0 10 0',
      '   1: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 66666 1 00000000 100 0 0 10 0',
      '   2: 0000000000000000FFFF00000100007F:1436 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 77777 1 00000000 100 0 0 10 0',
    ].join('\n')

    const parsed = parseProcNetTcp(sample, 'ipv6')
    expect(parsed.get('55555')).toEqual([5173])
    expect(parsed.get('66666')).toEqual([8080])
    expect(parsed.get('77777')).toEqual([5174])
    // 127.0.0.1 reaches the wildcard and the mapped bind, not `::1`.
    expect([...parseProcNetTcp(sample, 'dual_stack').values()]).toEqual([[8080], [5174]])
  })
})
