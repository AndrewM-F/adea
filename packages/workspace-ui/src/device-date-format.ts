import { deviceTimeZone } from '@adea-ai/state/device-time-zone'
import { zonedDateFormat } from '@adea-ai/workspace-nav/model'

/**
 * A formatter in the device's time zone as it is now, for every time the app draws. What draws it
 * is drawn again when the zone changes. One is built per zone and `key`, never per row, so a key
 * names one set of options.
 */
export const deviceDateFormat =
  (key: string, options: Intl.DateTimeFormatOptions, locale?: string) =>
  (): Intl.DateTimeFormat => {
    deviceTimeZone()
    return zonedDateFormat(key, locale, options)
  }
