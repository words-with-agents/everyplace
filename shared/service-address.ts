export const serviceAddressHelp = "Enter an address that starts with https://, without a password, ? or #."
export const serviceAddressLimit = 500

export function serviceUrl(address: string) {
  const value = address.trim()
  if (value.length > serviceAddressLimit) return
  const url = URL.parse(value)
  if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url
}
