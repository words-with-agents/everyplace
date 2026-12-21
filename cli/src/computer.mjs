import { spawn } from "node:child_process"
import { hostProblem, shCommand } from "fleethosts"
import { standardPlaces } from "fleethosts/places"
import { containsSecret } from "./redaction.mjs"
import { desktop } from "./mac-desktop.mjs"

const keys = ["enter", "tab", "escape", "backspace", "left", "right", "up", "down"]
const pixel = { type: "integer", minimum: 0 }
const fields = { list: [], screenshot: [], click: ["x", "y"], scroll: ["lines"], type: ["text"], key: ["key"], stop: [] }
const tool = {
  name: "cua",
  description: "Use a fleet desktop. List checks readiness and returns instructions without viewing the screen. Prefer browser automation for web tasks. Start with screenshot, specifying machine only if requested. Otherwise the first ready preferred Mac is chosen. Approval lasts five minutes. Click in image pixels from top left. Never type secrets. Stop before switching.",
  inputSchema: {
    type: "object", required: ["action"], additionalProperties: false,
    properties: {
      action: { type: "string", enum: Object.keys(fields) },
      machine: { type: "string", description: "Exact name, ID or configured SSH host for screenshot. Never substitute another computer." },
      x: pixel, y: pixel, lines: { type: "integer", minimum: -30, maximum: 30, description: "Positive scrolls up." },
      text: { type: "string", minLength: 1, maxLength: 20 }, key: { type: "string", enum: keys },
    },
  },
  annotations: { title: "Use a fleet computer", readOnlyHint: false, destructiveHint: true, idempotentHint: false },
}

function valid({ action, ...args }) {
  if (typeof action !== "string" || !Object.hasOwn(fields, action)) return false
  if (Object.keys(args).length !== fields[action].length) return false
  if (action === "click") return [args.x, args.y].every(n => Number.isSafeInteger(n) && n >= 0 && n < 32768)
  if (action === "scroll") return Number.isInteger(args.lines) && args.lines !== 0 && Math.abs(args.lines) <= 30
  if (action === "type") return typeof args.text === "string" && args.text.length > 0 && args.text.length <= 20 && !containsSecret(args.text) && !/\p{Cc}/u.test(args.text)
  if (action === "key") return keys.includes(args.key)
  return true
}

function message(text, isError = true) {
  return { result: { isError, content: [{ type: "text", text }] } }
}

const script = "exec /usr/bin/swift /dev/fd/3 3<<'SWIFT'\n" + desktop + "\nSWIFT"
function connect(target, env) {
  const options = { env, stdio: ["pipe", "pipe", "ignore"] }
  const child = target.local
    ? spawn("/bin/sh", ["-c", script], options)
    : spawn("ssh", ["-T", "-oBatchMode=yes", "-oConnectTimeout=8", "-oForwardAgent=no", "--", target.ssh, shCommand(standardPlaces("everyplace"), script)], options)
  const stream = child.stdout[Symbol.asyncIterator]()
  function close() {
    child.stdout.destroy()
    child.stdin.end()
    child.kill()
  }
  child.on("error", close)
  child.stdin.on("error", close)
  async function send(input, timeout = 15000) {
    const timer = setTimeout(close, timeout)
    try {
      child.stdin.write(JSON.stringify(input) + "\n")
      let line = ""
      while (!line.endsWith("\n")) {
        const { done, value } = await stream.next()
        if (done || line.length + value.length > 4000001) throw new Error()
        line += value.toString("ascii")
      }
      return line.trimEnd()
    } finally {
      clearTimeout(timer)
    }
  }
  return { send, close, get ended() { return child.exitCode !== null || child.signalCode !== null } }
}

const states = ["ready", "busy", "permissions", "inactive", "unpaired"]
async function probe(target, env, keep) {
  const { id, name, preference, instructions, ssh } = target
  const info = { id, name, preference, instructions }
  if (!target.online) return { ...info, status: "offline" }
  if (hostProblem(ssh) || !ssh.includes("@")) return { ...info, status: "invalid destination" }
  const connection = connect(target, env)
  try {
    const status = await connection.send({ id, user: ssh.split("@")[0] })
    if (status === "ready" && keep) return { ...info, status, connection }
    connection.close()
    return { ...info, status: states.includes(status) ? status : "unavailable" }
  } catch {
    connection.close()
    return { ...info, status: "unavailable" }
  }
}

export function computerSession(machines, env) {
  let selected, connection
  function close() {
    connection?.close()
    connection = selected = undefined
  }
  async function call({ machine, ...args }) {
    const { action } = args
    if (!valid(args) || (machine !== undefined && (action !== "screenshot" || typeof machine !== "string" || !machine.trim())))
      return message("Invalid computer action or arguments.")
    if (action === "stop") {
      close()
      return message("Stopped.", false)
    }
    if (!selected && !["screenshot", "list"].includes(action)) return message("Request a screenshot first.")
    try {
      const targets = await machines()
      const current = selected && targets.find(t => t.id === selected.id && t.ssh === selected.ssh && t.online)
      if (selected && (connection.ended || !current)) {
        close()
        return message("The selected computer is no longer available. Session stopped.")
      }
      if (action === "list") {
        const available = await Promise.all(targets.map(t => t.id === selected?.id
          ? { id: t.id, name: t.name, instructions: t.instructions, preference: t.preference, status: "selected" }
          : probe(t, env, false)))
        return message(JSON.stringify(available), false)
      }
      const candidates = machine === undefined
        ? targets.sort((a, b) => Number(b.preference === "preferred") - Number(a.preference === "preferred"))
        : targets.filter(t => t.id === machine || [t.name, t.ssh.split("@")[1]].some(name => name.toLowerCase() === machine.toLowerCase()))
      if (machine !== undefined && candidates.length !== 1) return message("Select a unique machine ID from list.")
      if (selected && machine !== undefined && candidates[0].id !== selected.id) return message("Stop before switching computers.")
      if (!selected) {
        const unavailable = []
        for (const target of candidates) {
          const result = await probe(target, env, true)
          if (result.connection) {
            selected = target
            connection = result.connection
            break
          }
          unavailable.push(result)
        }
        if (!selected) return message("No ready Mac. Check the active user, Screen Recording and Accessibility. " + JSON.stringify(unavailable))
      }
      const result = await connection.send(args, action === "screenshot" ? 60000 : 15000)
      if (action === "screenshot" && result.startsWith("/9j/") && /^[A-Za-z0-9+/]+=*$/.test(result)) {
        const { id, name, instructions } = current ?? selected
        return { result: { content: [
          { type: "text", text: JSON.stringify({ id, name, instructions }) },
          { type: "image", mimeType: "image/jpeg", data: result },
        ] } }
      }
      if (action !== "screenshot" && result === "ok") return message("Sent.", false)
      close()
      if (result === "denied") return message("The Mac declined access. Do not retry without permission.")
      if (result === "inactive") return message("The active desktop changed. Session stopped.")
      throw new Error()
    } catch {
      close()
      return message("Computer session unavailable or expired. Check the Mac and verify any action before retrying.")
    }
  }
  return { tool, call, close }
}
