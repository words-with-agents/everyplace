export type Delivery = { id: string; webhookId: string; at: number; outcome: string; state: string | null; detail: string | null }

export const deliveryFailed = (d: Delivery) => d.state === "failed" || ["rejected_signature", "expired"].includes(d.outcome)
