/** A webhook request or task run, as a computer reports it. */
export interface DeliveryState { outcome: string; state: string | null }
export interface Delivery extends DeliveryState { id: string; webhookId: string; at: number; detail: string | null }

const outcomeLabel: Record<string, string> = {
  accepted: "Accepted", duplicate: "Duplicate", filtered: "Filtered out", rejected_signature: "Bad signature",
  rate_limited: "Rate limited", disabled: "Disabled", expired: "Expired",
}
const stateLabel: Record<string, string> = { queued: "Waiting for a computer", claimed: "Picked up", started: "Running", finished: "Finished", failed: "Failed" }

export function deliveryStatus(d: DeliveryState) {
  if (d.outcome !== "accepted") return outcomeLabel[d.outcome] ?? d.outcome
  return stateLabel[d.state ?? ""] ?? "Accepted"
}
export const deliveryFailed = (d: DeliveryState) => d.state === "failed" || ["rejected_signature", "expired"].includes(d.outcome)

/** A run time in full, such as "Thu, Dec 17, 09:00". */
export const exactTime = new Intl.DateTimeFormat("en", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
