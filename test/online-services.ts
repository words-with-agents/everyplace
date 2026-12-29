import { registerHooks } from "node:module"

/** What a test can change about a service that is online only for the test. */
export interface OnlineService {
  /** The account that signs in, or `null` for a service that does not say which one it was. */
  account: string | null
  /** Where the service sends people to sign in, when it is not the service itself. */
  signInAt?: string
  /** The status that it answers to a request to end a sign-in. */
  revokeStatus: number
  /** Whether it answers with a stream of events, as many services do. */
  streams: boolean
  tools: Record<string, unknown>[]
  /** How many tools it lists at once. Without this, it lists them all. */
  perPage?: number
  /** The answer to a tool call. */
  run: (tool: string, input: unknown) => Response | object
  /** The tool calls that reached it. */
  calls: { tool: string; input: unknown }[]
  /** How many times it was asked for tools. */
  lists: number
  /** Every request that reached it. */
  requests: string[]
}

const online = new Map<string, OnlineService>()

/** Puts a service online at `https://<host>/mcp`. */
export function goOnline(host: string, service: Partial<OnlineService> = {}) {
  const added: OnlineService = {
    account: "ana@work.test", revokeStatus: 200, streams: false, calls: [], lists: 0, requests: [],
    tools: [
      { name: "find_notes", description: "Find notes", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "add_note", description: "Add a note", inputSchema: { type: "object" } },
    ],
    run: () => ({ content: [{ type: "text", text: "Done" }] }),
    ...service,
  }
  online.set(host, added)
  return added
}

// On Node.js, Connections asks the DNS where a service is. No service of a test has an address there.
registerHooks({
  resolve: (specifier, context, next) => specifier === "@vite-hub/runtime/fetch"
    ? { url: "data:text/javascript,export const publicFetch = (...request) => fetch(...request)", shortCircuit: true }
    : next(specifier, context),
})

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  const { host, origin, pathname } = new URL(request.url)
  const service = online.get(host)
  if (!service) throw new TypeError(`${host} is not online`)
  service.requests.push(`${request.method} ${pathname}`)
  switch (pathname) {
    case "/.well-known/oauth-protected-resource/mcp":
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [service.signInAt ?? origin] })
    case "/.well-known/oauth-authorization-server":
      return Response.json({
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`, revocation_endpoint: `${origin}/revoke`,
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      })
    case "/register":
      return Response.json({ ...await request.json(), client_id: "client-kept-secret" }, { status: 201 })
    case "/token": {
      const claims = Buffer.from(JSON.stringify({ sub: service.account, email: service.account })).toString("base64url")
      return Response.json({
        access_token: "key-kept-secret", refresh_token: "refresh-kept-secret", token_type: "Bearer", expires_in: 3600,
        ...(service.account ? { id_token: `e30.${claims}.` } : {}),
      })
    }
    case "/revoke":
      return new Response(null, { status: service.revokeStatus })
    case "/mcp": {
      if (request.headers.get("authorization") !== "Bearer key-kept-secret") return new Response(null, { status: 401 })
      const { id, method, params } = await request.json() as { id?: number; method: string; params: { name: string; arguments: unknown; cursor?: string } }
      if (id === undefined) return new Response(null, { status: 202 })
      let result: Response | object = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "Notes", version: "1" } }
      if (method === "tools/list") {
        const start = Number(params.cursor ?? 0), end = start + (service.perPage ?? service.tools.length)
        service.lists++
        result = { tools: service.tools.slice(start, end), ...(end < service.tools.length ? { nextCursor: String(end) } : {}) }
      }
      if (method === "tools/call") {
        service.calls.push({ tool: params.name, input: params.arguments })
        result = service.run(params.name, params.arguments)
        if (result instanceof Response) return result
      }
      const message = JSON.stringify({ jsonrpc: "2.0", id, result })
      return service.streams
        ? new Response(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\ndata: ${message}\n\n`, { headers: { "content-type": "text/event-stream" } })
        : new Response(message, { headers: { "content-type": "application/json", "mcp-session-id": "session-1" } })
    }
  }
  return new Response(null, { status: 404 })
}
