// ADEA serves its window from one fixed loopback port. While another program holds it there is no
// window to say so in, so a native box asks; before it, the app just never appeared.
type MessageBox = Readonly<{
  type: 'warning'
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
}>

/** Whether to try the port again. A box that cannot be shown means no. */
export async function askToRetryPort(
  port: number,
  show: (box: MessageBox) => Promise<{ response: number }>
): Promise<boolean> {
  try {
    const { response } = await show({
      type: 'warning',
      title: 'ADEA',
      message: 'ADEA can’t open',
      detail: `Another program is using port ${port}. Close it, or an ADEA that is still closing, then try again.`,
      buttons: ['Try again', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    })
    return response === 0
  } catch {
    return false
  }
}
