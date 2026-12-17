import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"
import { createUpstreamRouter } from "../src/upstream.ts"
import type { TeleproxyConfig } from "../src/config.ts"

async function listen(t: test.TestContext, server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return (server.address() as AddressInfo).port
}

test("coalesces concurrent HEAD /v1/models probes and still detects immediate primary recovery", async t => {
  let online = true
  let headCount = 0
  let releaseProbe: (() => void) | undefined
  const primary = createServer((req, res) => {
    if (req.method === "HEAD") {
      headCount++
      const reply = () => {
        if (!online) return res.destroy()
        res.writeHead(200).end()
      }
      if (releaseProbe) {
        const wait = releaseProbe
        releaseProbe = undefined
        setTimeout(() => { reply(); wait() }, 30)
      } else {
        reply()
      }
      return
    }
    res.writeHead(200).end()
  })
  const primaryPort = await listen(t, primary)
  const standbyPort = primaryPort === 65535 ? 65534 : primaryPort + 1
  const config: TeleproxyConfig = {
    host: "127.0.0.1",
    port: 0,
    clientToken: randomBytes(32).toString("hex"),
    maxTokens: 1024,
    timeoutMs: 5000,
    route: "native",
    upstream: new URL(`http://127.0.0.1:${primaryPort}`),
    upstreamKey: randomBytes(32).toString("hex"),
    upstreamAuth: "bearer",
    codexFallback: { port: standbyPort, key: randomBytes(32).toString("hex") },
  }
  const select = createUpstreamRouter(config)

  // 10 concurrent unpinned requests share one HEAD probe while it is in flight.
  releaseProbe = () => {}
  const concurrentPrimary = await Promise.all(
    Array.from({ length: 10 }, (_, i) => select(i % 2 === 0 ? "/v1/responses" : "/v1/models", new Headers())),
  )
  assert.equal(headCount, 1)
  for (const choice of concurrentPrimary) assert.equal(Number(choice.target.port), primaryPort)

  // Concurrent failures also coalesce to a single probe and fall back to standby.
  online = false
  releaseProbe = () => {}
  const concurrentStandby = await Promise.all(
    Array.from({ length: 10 }, () => select("/v1/responses", new Headers())),
  )
  assert.equal(headCount, 2)
  for (const choice of concurrentStandby) assert.equal(Number(choice.target.port), standbyPort)

  // Flipping primary online immediately selects primary on the very next request (no TTL cache).
  online = true
  const recovered = await select("/v1/responses", new Headers())
  assert.equal(headCount, 3)
  assert.equal(Number(recovered.target.port), primaryPort)
})
