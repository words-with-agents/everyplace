// OAuth scopes for services whose MCP servers need them named, from Google's MCP server guides
// (developers.google.com/workspace/{calendar,gmail}/api/guides/configure-mcp-server) and, for Search Console,
// from the scopes its server lists at /.well-known/oauth-protected-resource/mcp.
const scope = name => `https://www.googleapis.com/auth/${name}`

const CALENDAR_EVENTS = [scope("calendar.events")]
const GMAIL_COMPOSE = [scope("gmail.compose")]
const GMAIL_MODIFY = [scope("gmail.modify")]

const PRESETS = {
  "calendarmcp.googleapis.com": {
    metadata: [scope("calendar.calendarlist.readonly"), scope("calendar.events.freebusy")],
    read: [scope("calendar.calendarlist.readonly"), scope("calendar.events.freebusy"), scope("calendar.events.readonly")],
    writes: Object.fromEntries(["create_event", "update_event", "delete_event", "respond_to_event"].map(tool => [tool, CALENDAR_EVENTS])),
  },
  "gmailmcp.googleapis.com": {
    metadata: [scope("gmail.labels")],
    read: [scope("gmail.readonly")],
    writes: {
      ...Object.fromEntries(["create_draft", "update_draft", "send_message", "reply", "forward"].map(tool => [tool, GMAIL_COMPOSE])),
      ...Object.fromEntries([
        "apply_sensitive_message_label", "apply_sensitive_thread_label", "create_label", "update_label", "label_message", "label_thread",
        "unlabel_message", "unlabel_thread", "update_message_labels", "mark_message_spam", "mark_thread_spam", "unmark_message_spam",
        "unmark_thread_spam", "trash_message", "trash_thread", "untrash_message", "untrash_thread",
      ].map(tool => [tool, GMAIL_MODIFY])),
      create_filter: [scope("gmail.settings.basic")],
    },
  },
  // Both of its tools, sites_list and query, only read.
  "searchconsole.googleapis.com": { metadata: [scope("webmasters.readonly")], read: [scope("webmasters.readonly")], writes: {} },
}

/** Google's hosted MCP servers have no dynamic client registration, so they need an OAuth client. */
export const needsClient = url => URL.parse(url)?.hostname.endsWith(".googleapis.com") ?? false

/**
 * A hosted MCP server such as gmailmcp.googleapis.com, or Search Console's, which has no `mcp` in its host.
 * Other googleapis.com hosts, such as Cloud Storage, serve anyone's files.
 */
export const hostedByGoogle = url => /^https:\/\/(?:[a-z]+mcp|searchconsole)\.googleapis\.com$/.test(URL.parse(url)?.origin)

/**
 * The scopes for `access` (`metadata` or `read`) plus each write tool, or undefined for a service
 * without a preset. Throws for a write the preset does not know.
 */
export function presetScopes(url, access = "read", writes = []) {
  const preset = PRESETS[URL.parse(url)?.hostname ?? ""]
  if (!preset) return
  if (!["metadata", "read"].includes(access)) throw new Error("Use --access metadata or --access read.")
  const scopes = new Set(preset[access])
  for (const tool of writes) {
    if (!preset.writes[tool]) throw new Error(`No write scope is known for ${tool}. Known writes: ${Object.keys(preset.writes).join(", ")}.`)
    for (const name of preset.writes[tool]) scopes.add(name)
  }
  return [...scopes]
}
