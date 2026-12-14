export const MOBBIN_MCP = "https://api.mobbin.com/mcp"
export const SEARCH_TOOLS = ["search_screens", "search_flows", "search_sections"]
export const COLLECTION_TOOLS = ["list_collections", "get_collection_contents"]

export function isMobbinServer(url) {
  return url === MOBBIN_MCP
}

export function planCall(tool, input, schema, consent = {}) {
  if (!SEARCH_TOOLS.includes(tool) && !COLLECTION_TOOLS.includes(tool)) return deny(`${tool} is not a read this skill allows.`)
  const collection = consent.collection
  if (COLLECTION_TOOLS.includes(tool) && (typeof collection?.name !== "string" || !collection.name.trim())) return deny("Collections are private. Read one only after the user names it.")
  const properties = schema?.properties
  if (!properties) return deny(`No live input schema for ${tool}. Describe it first.`)
  const planned = { ...input }
  if (tool === "search_screens" && !Object.hasOwn(properties, "mode")) return deny("Cannot select standard mode.")
  if (Object.hasOwn(properties, "mode")) {
    planned.mode ??= "standard"
    if (planned.mode !== "standard" && planned.mode !== "deep") return deny("Unknown search mode.")
  }
  if (planned.mode === "deep" && consent.deep !== true) return deny("Deep Search costs AI credits. Use it only when the user asks for it.")
  if (tool === "get_collection_contents") {
    const field = consent.collectionField
    if (!field || !Object.hasOwn(properties, field) || !collection.id || planned[field] !== collection.id) {
      return deny(`Read only the collection the user named: ${collection.name}.`)
    }
  }
  for (const key of Object.keys(planned)) {
    if (!Object.hasOwn(properties, key)) return deny(`${tool} has no ${key} field in its live schema.`)
    const problem = invalid(planned[key], properties[key])
    if (problem) return deny(`${key} ${problem}`)
  }
  const missing = (schema.required ?? []).filter(key => !Object.hasOwn(planned, key))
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

export function resolveCollection(collections, name) {
  const matches = collections.filter(collection => collection.name === name)
  if (matches.length === 1) return { ok: true, collection: { name, id: matches[0].id } }
  return deny(matches.length ? `${matches.length} collections are named ${name}. Ask which one.` : `No collection is named ${name}.`)
}

export function cite(results, now = Date.now()) {
  const cited = []
  let dropped = 0
  for (const item of results ?? []) {
    const product = item?.app_name ?? item?.site_name
    const screens = Array.isArray(item?.screens) ? item.screens : [item]
    const image = screens.find(screen => {
      const expires = screen?.image?.url_expires_at ?? screen?.url_expires_at
      return httpsUrl(screen?.image?.url ?? screen?.image_url) && (expires === undefined || Date.parse(expires) > now)
    })
    if (typeof item?.id === "string" && typeof product === "string" && mobbinPage(item.mobbin_url) && image)
      cited.push({ id: item.id, product, source: item.mobbin_url, image: image.image?.url ?? image.image_url })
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
