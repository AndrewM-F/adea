import { createSignal } from 'solid-js'

// What a lead turn waits on is asked in its conversation, on its task and in Needs you, which reads
// it once a minute. An answer given in one of the first two has Needs you read again.
const [leadDecisions, setDecisions] = createSignal(0)
/** Grows with each answer a lead turn took in this window. */
export { leadDecisions }
export const leadDecided = (): void => void setDecisions((count) => count + 1)
