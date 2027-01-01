import { assertBodySize, defineHandler } from "h3"
import { MAX_ITEMS_BATCH_REQUEST_BYTES } from "../../shared/items-batch.ts"

// Middleware runs in filename order, so this one comes before `services.ts`, which reads bodies itself.
// The items batch is the largest request the API takes. Routes with a smaller limit still set their own.
export default defineHandler(event => {
  if (event.url.pathname.startsWith("/api/")) assertBodySize(event, MAX_ITEMS_BATCH_REQUEST_BYTES)
})
