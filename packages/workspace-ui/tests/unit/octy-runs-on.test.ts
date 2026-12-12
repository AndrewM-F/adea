// Settings › Octy › Runs on: the menu names the actual machines (this computer as "This computer"),
// offers Add machine above Off, and with no choice shows the machine that actually answers.
import { expect, test } from 'bun:test'

import { defaultOctyHost, octyHostChoices } from '../../src/octy-settings'

const desk = { deviceId: 'rnr_desk', name: 'AMF-MB-PRO.local' }
const vps = { deviceId: 'rnr_vps', name: 'build-vps' }

test('the menu lists machines by name, this computer first as This computer, then Add machine, then Off', () => {
  const options = octyHostChoices([vps, desk], desk.deviceId)
  expect(options.map((option) => option.label)).toEqual([
    'This computer',
    'build-vps',
    'Add machine',
    'Off',
  ])
  expect(options[0]).toMatchObject({ value: desk.deviceId, detail: 'AMF-MB-PRO.local' })
  expect(options.some((option) => option.label === 'First machine')).toBe(false)
})

test('without this computer among them, every machine shows its own name', () => {
  expect(octyHostChoices([vps, desk], undefined).map((option) => option.label)).toEqual([
    'AMF-MB-PRO.local',
    'build-vps',
    'Add machine',
    'Off',
  ])
})

test('with no choice, the machine the connection resolved answers, else the only machine', () => {
  expect(defaultOctyHost([desk, vps], vps.deviceId)).toBe(vps.deviceId)
  expect(defaultOctyHost([desk], undefined)).toBe(desk.deviceId)
  expect(defaultOctyHost([desk, vps], undefined)).toBeUndefined()
  // A resolved machine that is not listed is not shown as the answer.
  expect(defaultOctyHost([desk, vps], 'rnr_gone')).toBeUndefined()
})
