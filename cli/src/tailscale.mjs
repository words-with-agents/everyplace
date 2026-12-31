import { createHmac } from "node:crypto"
import { isIP } from "node:net"
import { createInterface } from "node:readline/promises"
import { sshRun, standardPlaces, tailnet } from "fleethosts"
import { npxCli } from "./origin.mjs"

const places = () => standardPlaces("everyplace")

// Scoped to the reporting computer so Everyplace never gets a Tailscale node ID.
const peerId = (token, id) => createHmac("sha256", token).update(id).digest("hex").slice(0, 32)
const address = (ips) => ips.find((ip) => isIP(ip) && !ip.includes("%"))
const peerLabel = /^[a-z0-9][a-z0-9_ -]{0,62}(?<! )$/i

export async function discoverPeers(token) {
  const net = await tailnet(places())
  if ("error" in net) return null
  const peers = new Map()
  for (const { id, host, ips, online } of net.peers) {
    if (!id || !peerLabel.test(host) || !address(ips)) continue
    if (!peers.get(id)?.online) peers.set(id, { id: peerId(token, id), name: host, online })
  }
  return [...peers.values()].sort((a, b) => Number(b.online) - Number(a.online)).slice(0, 100)
}

async function computers(remotePair) {
  const net = await tailnet(places())
  if ("error" in net) throw new Error(`Start Tailscale and sign in, or run ${remotePair} on the other computer.`)
  return net.peers.flatMap(({ id, host, ips, online }) => {
    const ip = address(ips)
    if (!online || !ip) return []
    return [{ id, ip, label: peerLabel.test(host) ? host : "Computer" }]
  })
}

export async function pairPeer({ input, output, log, post, skillsOnly, server, selected, token, viaNpx }) {
  const cli = npxCli(server)
  const restriction = skillsOnly ? " --skills-only" : ""
  const remotePair = `${cli} pair${restriction}`
  const retry = `${viaNpx ? cli : "everyplace"} pair --tailscale${restriction}`
  const peers = await computers(remotePair)
  if (!peers.length) throw new Error("No other computers are online. Open Tailscale on the computer you want to add and try again.")
  if (!selected) {
    log("These computers are online in Tailscale. Only choose one you trust with this profile.")
    peers.forEach((peer, index) => log(`  ${index + 1}. ${peer.label}`))
  }

  const rl = createInterface({ input, output })
  const lines = rl[Symbol.asyncIterator]()
  const ask = async (prompt) => {
    output.write(prompt)
    return (await lines.next()).value?.trim()
  }
  let peer
  try {
    if (selected) {
      peer = peers.find(({ id }) => token && id && peerId(token, id) === selected)
      if (!peer) throw new Error("Peer not found. Run this on the computer sharing the list and check that both are online.")
      if (await ask(`Trust ${peer.label} with this profile and pair over SSH? Type yes to continue: `) !== "yes") return 0
    } else {
      const choice = await ask("Computer number (Enter to cancel): ")
      if (!choice) return 0
      peer = peers[Number(choice) - 1]
      if (!peer) throw new Error("Choose a computer number from the list.")
    }
  } finally {
    rl.close()
  }

  const current = await computers(remotePair)
  if (!current.some(({ id, ip, label }) => id === peer.id && ip === peer.ip && label === peer.label)) {
    throw new Error(`That computer is no longer available. Run ${retry} again.`)
  }

  // This computer starts the request and shows the approval page; the other one claims its own token with the device code.
  const { startDevicePair } = await import("./device-pair.mjs")
  const { deviceCode, expiresIn } = await startDevicePair({ server, skillsOnly, post, log, computer: peer.label })
  const tried = await sshRun(places(), peer.ip, `${cli} pair --device-code-stdin --server ${server}${restriction}`, (expiresIn + 60) * 1000, {
    once: { input: deviceCode + "\n", connectTimeoutMs: 10_000 },
  })
  const result = "run" in tried ? tried.run : undefined
  if (result?.timedOut) throw new Error("Pairing timed out. Check Computers in Everyplace before trying again.")
  if (!result || result.spawnError || result.code === 255) {
    throw new Error(`SSH couldn't connect to ${peer.label}. Use OpenSSH 8.7 or newer and a computer you already reach over SSH, or run ${remotePair} there.`)
  }
  if (result.code === 2) {
    log(`Paired ${peer.label} and kept local changes. Run ${cli} sync on it to review the files.`)
    return 2
  }
  if (result.code !== 0) {
    if (result.stderr.includes("Already paired.")) throw new Error(`${peer.label} is already paired. Run ${cli} status there to see its profile.`)
    if (result.stderr.includes("Nobody approved this computer in time")) throw new Error(`Nobody approved ${peer.label} in time. Run ${retry} again.`)
    if (result.stderr.includes("This computer was not approved")) throw new Error(`${peer.label} was not approved. Run ${retry} again to ask once more.`)
    if (/^Paired .+ with /m.test(result.stdout)) throw new Error(`Paired ${peer.label}, but its first sync failed. Run ${cli} sync there to see why.`)
    throw new Error("Couldn't pair. Check that the other computer has Node.js 22.20 or newer and try again.")
  }
  log(`Paired and synced ${peer.label}. To keep it in sync, run this there:\n${cli} sync --watch`)
  return 0
}
