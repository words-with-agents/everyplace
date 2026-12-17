import { createHash } from "node:crypto"
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { Socket } from "node:net"
import { Readable, type Duplex } from "node:stream"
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
    onOpen?: (turnState: string | undefined) => void, onTurnState?: (turnState: string) => void, onLimit?: OnLimit },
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
  upstream.on("response", async response => {
    const status = response.statusCode ?? 502
    if (status === 429 && options.onLimit && response.headers["content-type"]?.startsWith("application/json")) {
      const body = new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status, headers: { "content-type": "application/json" },
      })
      await discardLimitResponse(body, options.onLimit)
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
    const observe = options.onTurnState && observeWebSocketTurnState(options.onTurnState, options.onLimit)
    if (peerHead.length) {
      observe?.(peerHead)
      const headBuf = Buffer.from(handshake)
      client.write(Buffer.concat([headBuf, peerHead], headBuf.length + peerHead.length))
    } else {
      client.write(handshake)
    }
    if (head.length) peer.write(head)
    client.pipe(peer).pipe(client)
    if (observe) peer.on("data", observe)
    settle(101)
  })
  upstream.end()
}
