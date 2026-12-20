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

function makeConfig(primaryPort: number, timeoutMs = 5000): { config: TeleproxyConfig, standbyPort: number } {
  const standbyPort = primaryPort === 65535 ? 65534 : primaryPort + 1
  return {
    standbyPort,
    config: {
      host: "127.0.0.1",
      port: 0,
      clientToken: randomBytes(32).toString("hex"),
      maxTokens: 1024,
      timeoutMs,
      route: "native",
      upstream: new URL(`http://127.0.0.1:${primaryPort}`),
      upstreamKey: randomBytes(32).toString("hex"),
      upstreamAuth: "bearer",
      codexFallback: { port: standbyPort, key: randomBytes(32).toString("hex") },
    },
  }
}

test("coalesces concurrent probes, caches healthy primary within TTL, and invalidates on failure or expiry", async t => {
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
  const { config, standbyPort } = makeConfig(primaryPort)
  let clock = 10_000
  const select = createUpstreamRouter(config, { probeTtlMs: 5_000, now: () => clock })

  // 10 concurrent unpinned requests share one HEAD probe while it is in flight.
  releaseProbe = () => {}
  const concurrentPrimary = await Promise.all(
    Array.from({ length: 10 }, (_, i) => select(i % 2 === 0 ? "/v1/responses" : "/v1/models", new Headers())),
  )
  assert.equal(headCount, 1)
  for (const choice of concurrentPrimary) assert.equal(Number(choice.target.port), primaryPort)

  // Subsequent unpinned requests within the TTL reuse cached primary without probing.
  const cached = await select("/v1/responses", new Headers())
  assert.equal(headCount, 1)
  assert.equal(Number(cached.target.port), primaryPort)

  // An upstream failure immediately invalidates the primary cache so the next request re-probes.
  online = false
  cached.onFailure?.()
  releaseProbe = () => {}
  const concurrentStandby = await Promise.all(
    Array.from({ length: 10 }, () => select("/v1/responses", new Headers())),
  )
  assert.equal(headCount, 2)
  for (const choice of concurrentStandby) assert.equal(Number(choice.target.port), standbyPort)

  // Fast connection resets stay uncached so immediate primary recovery is picked up right away.
  online = true
  const recovered = await select("/v1/responses", new Headers())
  assert.equal(headCount, 3)
  assert.equal(Number(recovered.target.port), primaryPort)

  // Advancing past the TTL triggers a fresh probe.
  clock += 5_000
  const rechecked = await select("/v1/responses", new Headers())
  assert.equal(headCount, 4)
  assert.equal(Number(rechecked.target.port), primaryPort)
})

test("caches standby on probe timeout so a hung tunnel does not stall every unpinned request", async t => {
  let stall = true
  let headCount = 0
  const primary = createServer((req, res) => {
    if (req.method === "HEAD") {
      headCount++
      if (stall) return
      res.writeHead(200).end()
      return
    }
    res.writeHead(200).end()
  })
  const primaryPort = await listen(t, primary)
  // timeoutMs=200 -> probe timeout = 100 ms.
  const { config, standbyPort } = makeConfig(primaryPort, 200)
  let clock = 50_000
  const select = createUpstreamRouter(config, { probeTtlMs: 5_000, now: () => clock })

  const first = await select("/v1/responses", new Headers())
  assert.equal(headCount, 1)
  assert.equal(Number(first.target.port), standbyPort)

  // Within the TTL, subsequent requests go straight to standby without hitting the hung tunnel again.
  const second = await select("/v1/responses", new Headers())
  assert.equal(headCount, 1)
  assert.equal(Number(second.target.port), standbyPort)

  // Once the TTL expires, the next request probes again and recovers when primary answers.
  stall = false
  clock += 5_000
  const third = await select("/v1/responses", new Headers())
  assert.equal(headCount, 2)
  assert.equal(Number(third.target.port), primaryPort)
})
