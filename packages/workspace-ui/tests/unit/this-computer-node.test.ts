// Settings › Machines › Your machines: this computer's account node is found by id (its Dev scope's
// node, or the node its own pairing names), never by host name, and shows its install chip.
import { expect, test } from 'bun:test'

import { isThisComputerNode, runtimeNodeInstallLabel } from '../../src/runtime-nodes-pane'

const node = { id: 'node-desk', controlPlaneRuntimeNodeRefId: 'rnr_desk' }

test('the Dev scope’s node is this computer', () => {
  expect(isThisComputerNode(node, { thisNodeId: 'node-desk' })).toBe(true)
})

test('the node this computer paired as is this computer, by runtime node or relay device id', () => {
  // A signed-in desktop's Dev scope is its local identity, not the node its Pi host paired as.
  expect(
    isThisComputerNode(node, {
      thisNodeId: 'local-identity',
      device: { runtimeNodeId: 'node-desk', deviceId: 'rnr_other' },
    })
  ).toBe(true)
  expect(
    isThisComputerNode(node, { device: { runtimeNodeId: 'node-x', deviceId: 'rnr_desk' } })
  ).toBe(true)
})

test('another machine, or no ids at all, is not this computer', () => {
  expect(isThisComputerNode(node, {})).toBe(false)
  expect(
    isThisComputerNode(
      { id: 'node-vps', controlPlaneRuntimeNodeRefId: null },
      { thisNodeId: 'node-desk', device: { runtimeNodeId: 'node-desk', deviceId: 'rnr_desk' } }
    )
  ).toBe(false)
})

test('the install chip reads Adea Desktop or Adea Server with its version', () => {
  expect(runtimeNodeInstallLabel({ kind: 'desktop', version: '0.170.1' })).toBe(
    'Adea Desktop v0.170.1'
  )
  expect(runtimeNodeInstallLabel({ kind: 'server', version: 'v0.158.0' })).toBe(
    'Adea Server v0.158.0'
  )
  expect(runtimeNodeInstallLabel(undefined)).toBeUndefined()
})
