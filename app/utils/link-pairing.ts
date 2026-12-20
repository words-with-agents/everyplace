/** A pairing link read from the address bar, held in memory only until the link page redeems it. */
export interface HeldPairing { link: string, at: number, offered?: boolean, source?: symbol }

let held: HeldPairing | null = null
let receiver: ((pairing: HeldPairing) => void) | null = null

/**
 * `at` is `performance.now()` when the page read the link. `offered` marks one the page was opened with, which
 * anyone could have sent: it pairs only after a click.
 */
export function holdPairing(link: string, at: number, offered = false, source?: symbol) {
  if (receiver) receiver({ link, at, offered, source })
  else held = { link, at, offered, source }
}

/** Hands over the link held so far, then each one read later, such as a link opened in this tab while the page is open. */
export function onPairing(take: (pairing: HeldPairing) => void) {
  receiver = take
  if (held) take(held)
  held = null
}
