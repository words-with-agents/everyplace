import { createHmac } from "node:crypto"
import { isIP } from "node:net"
import { createInterface } from "node:readline/promises"
import { standardPlaces, tailnet } from "fleethosts"
import { exec, program } from "fleethosts/exec"

// Scoped to the reporting computer so Loadout never gets a Tailscale node ID.
const peerId = (token, id) => createHmac("sha256", token).update(id).digest("hex").slice(0, 32)
const address = (ips) => ips.find((ip) => isIP(ip) && !ip.includes("%"))

export async function discoverPeers(token) {
  const net = await tailnet(standardPlaces("loadout"))
  if ("error" in net) return null
  const peers = new Map()
  for (const { id, host, ips, online } of net.peers) {
    if (!id || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(host) || !address(ips)) continue
    if (!peers.get(id)?.online) peers.set(id, { id: peerId(token, id), name: host, online })
  }
  return [...peers.values()].sort((a, b) => Number(b.online) - Number(a.online)).slice(0, 100)
}

async function computers() {
  const net = await tailnet(standardPlaces("loadout"))
  if ("error" in net) throw new Error("Start Tailscale and sign in, or run loadout pair on the other computer.")
  return net.peers.flatMap(({ id, host, ips, online }) => {
    const ip = address(ips)
    if (!online || !ip) return []
    const name = /^[a-z0-9_-]+$/i.test(host) ? host : "Computer"
    return [{ id, ip, label: name }]
  })
}

export async function pairPeer({ input, output, log, server, selected, token }) {
  const peers = await computers()
  if (!peers.length) throw new Error("No other computers are online. Open Tailscale on the computer you want to add and try again.")
  if (!selected) {
    log("These computers are online in Tailscale. Only choose one you trust with this workspace.")
    peers.forEach((peer, index) => log(`  ${index + 1}. ${peer.label}`))
  }

  const rl = createInterface({ input, output })
  const lines = rl[Symbol.asyncIterator]()
  const ask = async (prompt) => {
    output.write(prompt)
    return (await lines.next()).value?.trim()
  }
  let peer, code
  try {
    if (selected) {
      peer = peers.find(({ id }) => token && id && peerId(token, id) === selected)
      if (!peer) throw new Error("Peer not found. Run this on the computer sharing the list and check that both are online.")
      if (await ask(`Trust ${peer.label} with this workspace and pair over SSH? Type yes to continue: `) !== "yes") return 0
    } else {
      const choice = await ask("Computer number (Enter to cancel): ")
      if (!choice) return 0
      peer = peers[Number(choice) - 1]
      if (!peer) throw new Error("Choose a computer number from the list.")
    }
    code = await ask(`Enter the Loadout code to pair ${peer.label}: `)
    if (!code) return 0
  } finally {
    rl.close()
  }

  const current = await computers()
  if (!current.some(({ id, ip, label }) => id === peer.id && ip === peer.ip && label === peer.label)) {
    throw new Error("That computer is no longer available. Run loadout pair --tailscale again.")
  }

  // fleethosts.sshRun writes "fleet" to stdin. The peer's CLI needs the one-time code instead.
  const { command, prefix } = program("LOADOUT_SSH", "ssh")
  const cli = `npx --yes --package=${server}/loadout.tgz loadout`
  const result = await exec(command, [
    ...prefix, "-T",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes",
    "--", peer.ip, `${cli} pair --server ${server}`,
  ], { input: code + "\n", timeoutMs: 120_000 })
  if (result.timedOut) throw new Error("Pairing timed out. Check Computers in Loadout before trying again.")
  if (result.spawnError || result.code === 255) {
    throw new Error(`SSH couldn't connect to ${peer.label}. Use a computer you already reach over SSH, or run loadout pair there.`)
  }
  if (result.code === 2) {
    log(`Paired ${peer.label} and kept local changes. Run ${cli} sync on it to review the files.`)
    return 2
  }
  if (result.code !== 0) {
    if (result.stderr.includes("Already paired.")) throw new Error(`${peer.label} is already paired. Run ${cli} status there to see its workspace.`)
    throw new Error("Couldn't pair. Check that the other computer has Node.js 22.20 or newer and try a fresh code.")
  }
  log(`Paired and synced ${peer.label}. To keep it in sync, run this there:\n${cli} sync --watch`)
  return 0
}
