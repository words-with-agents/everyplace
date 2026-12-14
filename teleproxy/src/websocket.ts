import { createHash } from "node:crypto"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import type { Duplex } from "node:stream"
import { observeWebSocketTurnState, turnStateHeader } from "./continuations.ts"

const websocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

/** Forward a single RFC 6455 handshake and pipe frames unchanged, including close and control frames. */
export function upgradeResponses(
  req: IncomingMessage,
  client: Duplex,
  head: Buffer,
  options: { target: URL, headers: Headers, timeoutMs: number, id: string, finish: (status: number) => void,
    onOpen?: (turnState: string | undefined) => void, onTurnState?: (turnState: string) => void },
): void {
  const { target, headers, timeoutMs, id, finish } = options
  const key = req.headers["sec-websocket-key"]
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13"
    || typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return finish(400)

  const request = target.protocol === "https:" ? httpsRequest : httpRequest
  const upstream = request(target, {
    agent: false,
    headers: {
      ...Object.fromEntries(headers),
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": key,
      "sec-websocket-version": "13",
    },
  })

  let pending = true
  const timer = setTimeout(() => {
    settle(504)
    upstream.destroy()
  }, timeoutMs)
  function settle(status: number) {
    if (!pending) return
    pending = false
    clearTimeout(timer)
    finish(status)
  }
  client.once("close", () => {
    if (pending) {
      settle(499)
      upstream.destroy()
    }
  })
  upstream.on("error", () => settle(502))
  upstream.on("response", response => {
    const status = response.statusCode ?? 502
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
    const turnState = response.headers[turnStateHeader]
    const forwarded = options.onOpen && typeof turnState === "string" ? turnState : undefined
    options.onOpen?.(forwarded)
    client.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\nx-teleproxy-request-id: ${id}\r\n${forwarded ? `${turnStateHeader}: ${forwarded}\r\n` : ""}\r\n`)
    const observe = options.onTurnState && observeWebSocketTurnState(options.onTurnState)
    if (peerHead.length) {
      observe?.(peerHead)
      client.write(peerHead)
    }
    if (head.length) peer.write(head)
    if (observe) peer.on("data", observe)
    client.pipe(peer).pipe(client)
    settle(101)
  })
  upstream.end()
}
