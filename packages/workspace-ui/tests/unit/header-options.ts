import { until } from './until'

const items = () => [...document.querySelectorAll<HTMLElement>('[data-conversation-option]')]

/** Opens the conversation header's options menu, if it is not open. */
export async function openHeaderOptions(): Promise<readonly string[]> {
  await until(
    () => document.querySelector('[data-conversation-options]') !== null,
    'the options button'
  )
  if (items().length === 0) {
    const trigger = document.querySelector<HTMLElement>('[data-conversation-options]')!
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })
    )
    trigger.click()
    await until(() => items().length > 0, 'the options menu')
  }
  return items().map((item) => item.dataset['conversationOption']!)
}

export const headerOption = (id: string) =>
  items().find((item) => item.dataset['conversationOption'] === id)

/** Chooses an option of the header's menu, by the keyboard. */
export async function chooseHeaderOption(id: string): Promise<void> {
  await openHeaderOptions()
  const item = headerOption(id)
  if (!item) throw new Error(`No header option ${id}`)
  item.focus()
  item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}
