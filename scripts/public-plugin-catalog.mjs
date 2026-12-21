import { resolve4 } from "node:dns"
import { BlockList, isIP } from "node:net"
import { Agent } from "undici"

// Resolve at socket creation. A preflight DNS check followed by a fresh
// lookup in fetch would let a host switch to a private address.
const blocked = new BlockList()
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
  "203.0.113.0/24", "224.0.0.0/3",
]) {
  const [address, bits] = cidr.split("/")
  blocked.addSubnet(address, Number(bits))
}
blocked.addAddress("168.63.129.16") // Azure platform virtual IP

export function publicAddress(address) {
  return isIP(address) === 4 && !blocked.check(address)
}

const dispatcher = new Agent({
  connect: {
    family: 4,
    lookup(host, options, done) {
      resolve4(host, (error, addresses) => {
        if (error || !addresses.length || !addresses.every(publicAddress)) return done(new Error("No public address"))
        done(null, addresses[0], 4)
      })
    },
  },
})

export function publicUrl(input) {
  const url = URL.parse(input)
  if (url?.protocol !== "https:" || url.port || url.username || url.password || url.hash) return
  if (isIP(url.hostname) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname)) return
  return url
}

export function publicRequest(input, init) {
  const url = publicUrl(input)
  if (!url) throw new Error("Expected a public HTTPS endpoint")
  return fetch(url, { ...init, dispatcher, redirect: "manual", credentials: "omit" })
}
