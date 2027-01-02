import { serviceUrl } from "../../shared/service-address.ts"
import { plugins } from "@everyplace/ai-plugins"

/** The addresses of services that somebody signed in to and reviewed. Nobody did that yet. */
const verified = new Set<string>()
const catalog = new Set(plugins.flatMap(({ mcp }) => mcp ? [new URL(mcp).href] : []))

/** What Everyplace knows about the service at this address, in words for the person who connects it. */
export function serviceTier(address: string) {
  if (verified.has(address)) return { label: "Verified", note: "We signed in to this service and reviewed what it offers." }
  if (catalog.has(address)) return { label: "In the catalog", note: "This address is in our catalog, but we have not checked the service." }
  return { label: "Any address", note: "We don’t know this service. Continue only if you trust who runs it." }
}

export function serviceConnection(address: string) {
  const url = serviceUrl(address)
  if (url) return { url, address }
  const name = address.trim().toLowerCase().replace(/\s+/g, " ")
  const match = plugins.find(plugin => plugin.name.toLowerCase() === name)
  const endpoint = match?.mcp && serviceUrl(match.mcp)
  if (endpoint) return { url: endpoint, address: endpoint.href }
}

export { serviceUrl }
export { serviceAddressHelp, serviceAddressLimit } from "../../shared/service-address.ts"

function isJson(text: string) {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * Something that a service or an assistant wrote, with the characters that are invisible or reorder text spelled out.
 * A backslash that starts the same spelling is spelled out too, so two different texts never look the same.
 */
export const visibleText = (text: string) => text.replace(
  /(?!\n|\t|‍|️)[\p{C}\p{Default_Ignorable_Code_Point}]|(?<!\p{Extended_Pictographic}|\p{Emoji_Modifier}|️)(?:‍|️)|\\(?=u\{)/gu,
  character => `\\u{${character.codePointAt(0)!.toString(16)}}`,
)

/** The names of services in a sentence. */
export const nameList = (names: string[]) => new Intl.ListFormat("en").format(names.map(visibleText))

/** A value as the service will receive it. Text shows without quotes unless it could be taken for something else. */
export const visibleValue = (value: unknown) => visibleText(typeof value === "string" && value.trim() === value && value && !isJson(value) ? value : JSON.stringify(value, null, 2))

interface RequestError { name?: string; status?: number; cause?: RequestError; data?: { message?: string; data?: { code?: string } } }

/** Why a request to Everyplace failed, for the person. */
export function problemText(error: unknown) {
  const { cause, data } = (error ?? {}) as RequestError
  if (data?.data?.code === "SIGNED_OUT") return "You’re signed out. Reload the page and sign in again."
  if (data?.message) return visibleText(data.message)
  // `useFetch` wraps the failed request and calls it a 500 even when nothing answered. The auth client throws the TypeError of `fetch`.
  const { name, status } = cause?.name === "FetchError" ? cause : (error ?? {}) as RequestError
  if (!status && (name === "FetchError" || name === "TypeError")) return "Everyplace can’t be reached. Check your connection and try again."
  return "That didn’t work. Try again."
}
