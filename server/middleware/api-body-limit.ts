import { assertBodySize, defineHandler } from "h3"
import { MAX_ITEMS_BATCH_REQUEST_BYTES } from "../../shared/items-batch.ts"

// Middleware runs in filename order, so this one comes before `services.ts`, which reads bodies itself.
// The items batch is the largest request the API takes. Routes with a smaller limit still set their own.
export default defineHandler(async event => {
  const req = event.req
  if (!event.url.pathname.startsWith("/api/") || !req.body) return
  assertBodySize(event, MAX_ITEMS_BATCH_REQUEST_BYTES)
  // Keep the stream lazy where handlers impose tighter limits before parsing.
  const path = event.url.pathname
  if (req.method === "POST" && (
    /^\/api\/telemetry\/?$/.test(path)
    || /^\/api\/hooks\/[^/]+\/[^/]+\/?$/.test(path)
    || /^\/api\/device\/(actions|jobs|limitations|services|teleproxy|usage|workflows)\/?$/.test(path)
  )) return

  // Finish the bounded read before downstream parsers can swallow a 413. Give MCP a
  // fresh request so it can clone the body to plan its release query.
  const body = await event.req.arrayBuffer()
  const { method, headers, signal, runtime, ip, context } = req
  const replay: typeof req = Object.assign(new Request(req.url, { method, headers, signal, body }), {
    runtime, ip, context, waitUntil: req.waitUntil?.bind(req),
  })
  // Like H3’s assertBodySize, replace the request on the event shared with downstream handlers.
  Object.assign(event, { req: replay })
})
