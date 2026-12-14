export const MOBBIN_MCP = "https://api.mobbin.com/mcp"
export const SEARCH_TOOLS = ["search_screens", "search_flows", "search_sections"]
export const COLLECTION_TOOLS = ["list_collections", "get_collection_contents"]

/** True only for Mobbin's own server. A matching name at another URL is not Mobbin. */
export function isMobbinServer(url) {
  return url === MOBBIN_MCP
}

/**
 * Turns one requested call into the exact input to send, or refuses.
 * `schema` is the tool's live `inputSchema`. `consent` holds what the user asked for in this conversation:
 * `collection` ({ name, id }) once they named one of their collections, `deep` once they asked for Deep Search.
 */
export function planCall(tool, input, schema, consent = {}) {
  if (!SEARCH_TOOLS.includes(tool) && !COLLECTION_TOOLS.includes(tool)) return deny(`${tool} is not a read this skill allows.`)
  if (COLLECTION_TOOLS.includes(tool) && !consent.collection) return deny("Collections are private. Read one only after the user names it.")
  const properties = schema?.properties
  if (!properties) return deny(`No live input schema for ${tool}. Describe it first.`)
  const planned = { ...input }
  if (tool === "search_screens" && "mode" in properties) planned.mode ??= "standard"
  if (planned.mode === "deep" && !consent.deep) return deny("Deep Search costs AI credits. Use it only when the user asks for it.")
  if (tool === "get_collection_contents" && !Object.values(planned).includes(consent.collection.id)) {
    return deny(`Read only the collection the user named: ${consent.collection.name}.`)
  }
  for (const key of Object.keys(planned)) {
    if (!(key in properties)) return deny(`${tool} has no ${key} field in its live schema.`)
    const problem = invalid(planned[key], properties[key])
    if (problem) return deny(`${key} ${problem}`)
  }
  const missing = (schema.required ?? []).filter(key => !(key in planned))
  if (missing.length) return deny(`${tool} requires ${missing.join(", ")}.`)
  return { ok: true, tool, input: planned }
}

function invalid(value, field = {}) {
  if (field.enum && !field.enum.includes(value)) return `must be one of ${field.enum.join(", ")}`
  if (field.type === "string" && typeof value !== "string") return "must be text"
  if (field.type === "integer" && !Number.isInteger(value)) return "must be a whole number"
  if (field.type === "array" && !Array.isArray(value)) return "must be a list"
  const size = typeof value === "string" || Array.isArray(value) ? value.length : value
  if (size < (field.minimum ?? field.minLength ?? field.minItems ?? -Infinity)) return "is too small"
  if (size > (field.maximum ?? field.maxLength ?? field.maxItems ?? Infinity)) return "is too large"
}

/** Finds the one collection whose name matches exactly. Never picks the closest. */
export function resolveCollection(collections, name) {
  const matches = collections.filter(collection => collection.name === name)
  if (matches.length === 1) return { ok: true, collection: { name, id: matches[0].id } }
  return deny(matches.length ? `${matches.length} collections are named ${name}. Ask which one.` : `No collection is named ${name}.`)
}

/** Keeps results with a Mobbin page and a live HTTPS image, and counts the rest so the reply can say so. */
export function cite(results, now = Date.now()) {
  const cited = []
  let dropped = 0
  for (const item of results ?? []) {
    const image = item.image?.url ?? item.image_url
    const expires = item.image?.url_expires_at
    const ok = typeof item.id === "string" && typeof item.app_name === "string" && mobbinPage(item.mobbin_url)
      && httpsUrl(image) && (expires === undefined || Date.parse(expires) > now)
    if (ok) cited.push({ id: item.id, product: item.app_name, source: item.mobbin_url, image })
    else dropped++
  }
  return { cited, dropped }
}

function mobbinPage(value) {
  const url = typeof value === "string" ? URL.parse(value) : null
  return url?.protocol === "https:" && url.hostname === "mobbin.com" && url.pathname.length > 1
}

function httpsUrl(value) {
  return typeof value === "string" && URL.parse(value)?.protocol === "https:"
}

function deny(reason) {
  return { ok: false, reason }
}
