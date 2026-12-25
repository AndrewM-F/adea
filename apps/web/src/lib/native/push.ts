import { plugins } from './bridge'
import { nativeShell } from './shell'

/** Where the server sends this installation's notifications. */
export type PushDevice = Readonly<{
  platform: 'ios' | 'android'
  token: string
  /** Which build of the app this is: Apple knows each as its own app. */
  channel: string
}>

export type PushPermission = 'granted' | 'denied' | 'prompt'

type Handle = { remove(): Promise<void> }
type Notice = { id?: string | number; tag?: string; data?: { noticeId?: unknown } }

/** The part of Capacitor's push plugin this client calls. */
export type PushPlugin = {
  checkPermissions(): Promise<{ receive: string }>
  requestPermissions(): Promise<{ receive: string }>
  createChannel(channel: { id: string; name: string; importance: number }): Promise<void>
  register(): Promise<void>
  unregister(): Promise<void>
  getDeliveredNotifications(): Promise<{ notifications: Notice[] }>
  removeDeliveredNotifications(delivered: { notifications: Notice[] }): Promise<void>
  addListener(event: 'registration', listener: (token: { value: string }) => void): Promise<Handle>
  addListener(
    event: 'registrationError',
    listener: (error: { error: string }) => void
  ): Promise<Handle>
  addListener(
    event: 'pushNotificationReceived',
    listener: (notice: Notice) => void
  ): Promise<Handle>
  addListener(
    event: 'pushNotificationActionPerformed',
    listener: (action: { actionId: string; notification: Notice }) => void
  ): Promise<Handle>
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The notice a notification carries; anything else in it is ignored. */
export function noticeIdOf(notice: Notice | undefined): string | undefined {
  const id = notice?.data?.noticeId
  return typeof id === 'string' && UUID.test(id) ? id : undefined
}

/** An Android build without Firebase crashes when it registers, so the app says when it can. */
const supported = () => {
  const shell = nativeShell()
  return shell?.supported === true && shell.push
}

const device = (token: string): PushDevice => ({
  platform: /\bAndroid\b/.test(navigator.userAgent) ? 'android' : 'ios',
  token,
  channel: nativeShell()?.channel ?? 'production',
})

const permissionOf = (receive: string): PushPermission =>
  receive === 'granted' || receive === 'denied' ? receive : 'prompt'

/** Whether the app may show notifications. It never asks. */
export async function permission(): Promise<PushPermission | 'unsupported'> {
  if (!supported()) return 'unsupported'
  const { push } = await plugins()
  return permissionOf((await push.checkPermissions()).receive)
}

/** Asks if it has to, then registers. `denied` when the person said no. */
export async function register(): Promise<PushDevice | 'denied' | 'unsupported'> {
  if (!supported()) return 'unsupported'
  const { push } = await plugins()
  let state = permissionOf((await push.checkPermissions()).receive)
  if (state === 'prompt') state = permissionOf((await push.requestPermissions()).receive)
  if (state !== 'granted') return 'denied'
  if (/\bAndroid\b/.test(navigator.userAgent)) {
    await push.createChannel({ id: 'octy-updates', name: 'Updates', importance: 3 })
    await push.createChannel({ id: 'octy-decisions', name: 'Decisions', importance: 4 })
  }
  const handles: Handle[] = []
  try {
    const answer = Promise.withResolvers<string>()
    handles.push(await push.addListener('registration', ({ value }) => answer.resolve(value)))
    handles.push(
      await push.addListener('registrationError', ({ error }) => answer.reject(new Error(error)))
    )
    const [token] = await Promise.all([answer.promise, push.register()])
    return device(token)
  } finally {
    for (const handle of handles) void handle.remove()
  }
}

/** Follows one plugin event. Returns the cleanup. */
function follow(listen: (push: PushPlugin) => Promise<Handle>): () => void {
  if (!supported()) return () => undefined
  let handle: Handle | undefined
  let stopped = false
  void plugins()
    .then(({ push }) => (stopped ? undefined : listen(push)))
    .then((added) => {
      if (stopped) void added?.remove()
      else handle = added
    })
    .catch((error: unknown) => console.warn('[octy] Notifications did not start', error))
  return () => {
    stopped = true
    void handle?.remove()
  }
}

/** The system replaced this installation's token. */
export const onTokenChange = (changed: (device: PushDevice) => void) =>
  follow((push) => push.addListener('registration', ({ value }) => changed(device(value))))

/** A notification was tapped, including the one that started the app. */
export const onOpened = (opened: (notice: { noticeId: string }) => void) =>
  follow((push) =>
    push.addListener('pushNotificationActionPerformed', ({ actionId, notification }) => {
      const noticeId = noticeIdOf(notification)
      if (actionId === 'tap' && noticeId) opened({ noticeId })
    })
  )

/** A notification arrived while Octy is on screen. The system shows none of its own. */
export const onReceivedInForeground = (received: (notice: { noticeId: string }) => void) =>
  follow((push) =>
    push.addListener('pushNotificationReceived', (notice) => {
      const noticeId = noticeIdOf(notice)
      if (noticeId) received({ noticeId })
    })
  )

/**
 * Takes these notices off the lock screen. The server names each notification by its notice: the
 * `tag` on Android, and the collapse id on iOS, which becomes the notification's own id.
 */
export async function clear(noticeIds: readonly string[]): Promise<void> {
  if (!supported() || noticeIds.length === 0) return
  const { push } = await plugins()
  const { notifications } = await push.getDeliveredNotifications()
  const named = notifications.filter((notice) =>
    noticeIds.includes(notice.tag ?? noticeIdOf(notice) ?? String(notice.id))
  )
  if (named.length > 0) await push.removeDeliveredNotifications({ notifications: named })
}

/** Stops notifications for this installation, as on sign-out. */
export async function unregister(): Promise<void> {
  if (!supported()) return
  await (await plugins()).push.unregister()
}
