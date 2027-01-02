import { createHash } from "node:crypto"
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { Socket } from "node:net"
import { Readable, Transform, type Duplex } from "node:stream"
import { codexResponseHeaders, discardLimitResponse, observeWebSocketTurnState, turnStateHeader, type OnLimit } from "./continuations.ts"

const websocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const wsHttpAgent = new HttpAgent({ keepAlive: false, maxSockets: Infinity })
const wsHttpsAgent = new HttpsAgent({ keepAlive: false, maxSockets: Infinity, maxCachedSessions: 100 })

/** Forward a single RFC 6455 handshake and pipe frames unchanged, including close and control frames. */
export function upgradeResponses(
  req: IncomingMessage,
  client: Duplex,
  head: Buffer,
  options: { target: URL, headers: Headers, timeoutMs: number, id: string, finish: (status: number) => void,
    ended?: () => boolean, onOpen?: (turnState: string | undefined) => void, onTurnState?: (turnState: string) => void, onLimit?: OnLimit },
): void {
  const { target, headers, timeoutMs, id, finish } = options
  const key = req.headers["sec-websocket-key"]
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13"
    || typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return finish(400)

  const isHttps = target.protocol === "https:"
  const request = isHttps ? httpsRequest : httpRequest
  const upstream = request(target, {
    agent: isHttps ? wsHttpsAgent : wsHttpAgent,
    headers: {
      ...Object.fromEntries(headers),
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": key,
      "sec-websocket-version": "13",
    },
  })

  let pending = true
  let drainingLimit = false
  const timer = setTimeout(() => {
    settle(504)
    upstream.destroy()
  }, timeoutMs)
  function settle(status: number) {
    if (!pending) return
    pending = false
    clearTimeout(timer)
    finish(drainingLimit ? 429 : status)
  }
  client.once("close", () => {
    if (pending) {
      settle(499)
      upstream.destroy()
    }
  })
  upstream.on("error", () => settle(502))
  upstream.on("response", async response => {
    const status = response.statusCode ?? 502
    if (status === 429 && options.onLimit && response.headers["content-type"]?.startsWith("application/json")) {
      const body = new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status, headers: { "content-type": "application/json" },
      })
      // Client cancellation, a reset or a deadline can interrupt the body, but the pool still needs the 429 for cooldown.
      drainingLimit = true
      await discardLimitResponse(body, options.onLimit, AbortSignal.timeout(Math.min(200, Math.max(1, Math.floor(timeoutMs / 2)))))
    }
    response.destroy()
    settle(status >= 400 && status < 600 ? status : 502)
  })
  upstream.on("upgrade", (response, peer, peerHead) => {
    const accept = createHash("sha1").update(key + websocketGuid).digest("base64")
    if (!pending || client.destroyed || response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== "websocket"
      || response.headers["sec-websocket-accept"] !== accept || response.headers["sec-websocket-extensions"]
      || response.headers["sec-websocket-protocol"]) {
      peer.destroy()
      return settle(502)
    }
    peer.on("error", () => peer.destroy())
    peer.once("close", () => client.end())
    client.once("close", () => peer.destroy())
    if (client instanceof Socket) client.setKeepAlive(true, 30_000)
    peer.setKeepAlive?.(true, 30_000)
    const turnState = response.headers[turnStateHeader]
    options.onOpen?.(typeof turnState === "string" ? turnState : undefined)
    const forwarded = codexResponseHeaders.filter(name => response.headers[name]).map(name => `${name}: ${response.headers[name]}\r\n`).join("")
    const handshake = `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\nx-teleproxy-request-id: ${id}\r\n${forwarded}\r\n`
    const guard = options.ended && guardTurns(options.ended, () => {
      peer.destroy()
      const reason = Buffer.from("Codex subscription has ended. Start a new conversation with an active subscription.")
      // Policy violation (1008), followed by the UTF-8 close reason.
      client.end(Buffer.concat([Buffer.from([0x88, reason.length + 2, 0x03, 0xf0]), reason]))
    })
    const observe = options.onTurnState && observeWebSocketTurnState(options.onTurnState, options.onLimit, guard?.done)
    if (peerHead.length) {
      observe?.(peerHead)
      const headBuf = Buffer.from(handshake)
      client.write(Buffer.concat([headBuf, peerHead], headBuf.length + peerHead.length))
    } else {
      client.write(handshake)
    }
    peer.pipe(client)
    guard?.stream.pipe(peer)
    const input = guard?.stream ?? peer
    if (head.length) input.write(head)
    client.pipe(input)
    if (observe) peer.on("data", observe)
    settle(101)
  })
  upstream.end()
}

// Responses starts a turn with a data message. Track only frame boundaries so
// large masked prompts stream through without copying or decoding their payloads.
export function guardTurns(ended: () => boolean, close: () => void) {
  const header = Buffer.alloc(10)
  let used = 0
  let remaining = 0
  let active = false
  let rejected = false
  const stream = new Transform({
    transform(chunk: Buffer, _, callback) {
      if (rejected) return callback()
      let offset = 0
      while (offset < chunk.length) {
        if (remaining) {
          const count = Math.min(remaining, chunk.length - offset)
          remaining -= count
          offset += count
          continue
        }
        if (!used) {
          const opcode = chunk[offset] & 15
          if (opcode === 1 || opcode === 2) {
            if (ended()) {
              rejected = true
              if (offset) this.push(chunk.subarray(0, offset))
              if (!active) close()
              return callback()
            }
            active = true
          }
        }
        header[used++] = chunk[offset++]
        if (used < 2) continue
        const code = header[1] & 127
        if (used < (code === 127 ? 10 : code === 126 ? 4 : 2)) continue
        const length = code === 127 ? Number(header.readBigUInt64BE(2)) : code === 126 ? header.readUInt16BE(2) : code
        remaining = length + (header[1] & 128 ? 4 : 0)
        used = 0
      }
      callback(null, chunk)
    },
  })
  return {
    stream,
    done() {
      active = false
      if (rejected) close()
    },
  }
}
