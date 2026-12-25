import { createSignal } from 'solid-js'
import { visibleInterval } from './visible-interval'

const read = () => new Intl.DateTimeFormat().resolvedOptions().timeZone
const [zone, setZone] = createSignal(read())

/**
 * The device's time zone, as a signal: read it where a drawn time is formatted, and the time is
 * drawn again when the device travels. The browser tells no page of such a change.
 */
export const deviceTimeZone = zone

const look = () => void setZone(read())

/** Keeps {@link deviceTimeZone} current while a shell is mounted. Answers with how to stop. */
export function followDeviceTimeZone(): () => void {
  look()
  return visibleInterval(look, 60_000)
}
