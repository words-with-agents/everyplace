import { plugins } from "@everyplace/ai-plugins"

export const serviceAddressHelp = "Enter an address that starts with https://, without a password, ? or #."
export const serviceAddressLimit = 500

export function serviceUrl(address: string) {
  const value = address.trim()
  if (value.length > serviceAddressLimit) return
  const url = URL.parse(value)
  if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url
}

/** The services that some words name, by an address or by a name in the catalog. */
export function namedServices(words: string[]) {
  const said = words.map(word => word.toLowerCase())
  const addresses = words.flatMap(word => serviceUrl(word) ?? []).map(url => ({ name: url.host, url }))
  const known = plugins.flatMap(({ name, mcp }) => mcp && name.toLowerCase().split(" ").every(part => said.includes(part)) ? [{ name, url: new URL(mcp) }] : [])
  return [...new Map([...addresses, ...known].map(service => [service.url.href, service])).values()]
}
