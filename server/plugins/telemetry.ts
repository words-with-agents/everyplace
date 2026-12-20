import type { WideEvent } from "evlog"
import { sendToOTLP } from "evlog/otlp"
import { definePlugin } from "nitro"
import { useServerEnv } from "vite-hub/env"
import { pageviewUrl, scrubEvent, shouldDrainEvent } from "../utils/telemetry"

async function drainEvent(event: WideEvent) {
  const { host, projectToken } = useServerEnv().posthog
  const token = projectToken.unseal()
  if (!token || !host) return

  const logs = sendToOTLP(event, {
    endpoint: host + "/i",
    headers: { Authorization: "Bearer " + token },
    protocol: "http/protobuf",
    recordShape: "compact",
    timeout: 3000,
    retries: 0,
  })
  const requests: Promise<unknown>[] = [logs]
  if (event.visit && event.action === "view" && event.status === 204) {
    requests.push(fetch(host + "/i/v0/e/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({
        api_key: token,
        event: "$pageview",
        properties: {
          distinct_id: event.visit, view: event.view,
          $current_url: pageviewUrl(String(event.view)),
          $process_person_profile: false, $geoip_disable: true,
        },
      }),
    }).then(response => { if (!response.ok) throw new Error("Pageview refused") }))
  }
  const results = await Promise.allSettled(requests)
  if (results.some(result => result.status === "rejected")) console.warn("[everyplace] PostHog delivery failed")
}

export default definePlugin((app) => {
  app.hooks!.hook("evlog:enrich", ({ event }) => scrubEvent(event))
  app.hooks!.hook("evlog:drain", ({ event }) => {
    if (!shouldDrainEvent(event)) return
    return drainEvent(event)
  })
})
