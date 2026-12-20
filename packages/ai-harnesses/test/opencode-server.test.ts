import { createServer } from "node:http"
import type { Interface } from "node:readline"
import { expect, onTestFinished, test, vi } from "vitest"

const tracked: { rl: Interface, closeSpy: ReturnType<typeof vi.spyOn>, closed: boolean }[] = []

vi.mock("node:readline", async importOriginal => {
  const actual = await importOriginal<typeof import("node:readline")>()
  return {
    ...actual,
    createInterface(...args: Parameters<typeof actual.createInterface>) {
      const rl = actual.createInterface(...args)
      const entry = { rl, closeSpy: vi.spyOn(rl, "close"), closed: false }
      rl.once("close", () => {
        entry.closed = true
      })
      tracked.push(entry)
      return rl
    },
  }
})

const { server } = await import("../src/opencode-server.js")

test("closes startup readline interfaces on resolve and keeps draining stdout/stderr", async () => {
  tracked.length = 0
  const httpServer = createServer((req, res) => {
    if (req.url === "/api/info") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ version: "2.2.6" }))
      return
    }
    res.writeHead(204).end()
  })
  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    httpServer.closeAllConnections()
    httpServer.close()
  })
  const address = httpServer.address()
  if (!address || typeof address === "string") throw new Error("Missing server port")
  const url = "http://127.0.0.1:" + address.port

  // Emit >128KB to both stdout and stderr after startup to confirm neither pipe blocks after rl.close().
  const script = `
    console.log("opencode server listening on " + process.env.URL)
    const burst = "x".repeat(16384) + "\\n"
    for (let i = 0; i < 12; i++) {
      process.stdout.write(burst)
      process.stderr.write(burst)
    }
    process.stdin.resume()
  `
  const api = await server({
    command: process.execPath,
    args: ["-e", script],
    environment: { URL: url },
    settings: {},
  })
  onTestFinished(() => api.close())

  expect(tracked).toHaveLength(2)
  for (const entry of tracked) {
    expect(entry.closeSpy).toHaveBeenCalledTimes(1)
    expect(entry.closed).toBe(true)
  }
  expect(api.v2).toBe(true)
})

test("closes startup readline interfaces when startup fails", async () => {
  tracked.length = 0
  await expect(server({
    command: process.execPath,
    args: ["-e", "process.exit(1)"],
    environment: {},
    settings: {},
  })).rejects.toThrow("OpenCode exited before startup")

  expect(tracked).toHaveLength(2)
  for (const entry of tracked) {
    expect(entry.closeSpy).toHaveBeenCalled()
    expect(entry.closed).toBe(true)
  }

  tracked.length = 0
  await expect(server({
    command: "nonexistent-opencode-binary-for-test",
    args: [],
    environment: {},
    settings: {},
  })).rejects.toThrow()

  expect(tracked).toHaveLength(2)
  for (const entry of tracked) {
    expect(entry.closeSpy).toHaveBeenCalledTimes(1)
    expect(entry.closed).toBe(true)
  }
})
