import { spawn } from "node:child_process"
import { hostProblem, shCommand } from "fleethosts"
import { standardPlaces } from "fleethosts/places"
import { containsSecret } from "./redaction.mjs"
import { desktop } from "./mac-desktop.mjs"

const keys = ["enter", "tab", "escape", "backspace", "left", "right", "up", "down"]
const pixel = { type: "integer", minimum: 0 }
const fields = { screenshot: [], click: ["x", "y"], type: ["text"], key: ["key"], stop: [] }
const tool = {
  name: "computer",
  description: "Start with screenshot. The Mac asks for five minutes of control. Click using screenshot pixels from top left, type up to 20 UTF-16 units, or press a key. Never type secrets. Call stop when finished.",
  inputSchema: {
    type: "object", required: ["action"], additionalProperties: false,
    properties: {
      action: { type: "string", enum: Object.keys(fields) }, x: pixel, y: pixel,
      text: { type: "string", minLength: 1, maxLength: 20 }, key: { type: "string", enum: keys },
    },
  },
  annotations: { title: "Control the configured Mac", readOnlyHint: false, destructiveHint: true, idempotentHint: false },
}

function valid(args) {
  const { action, text, key } = args
  if (typeof action !== "string" || !Object.hasOwn(fields, action)) return false
  if (Object.keys(args).length !== fields[action].length + 1) return false
  if (action === "click") return [args.x, args.y].every(n => Number.isSafeInteger(n) && n >= 0 && n < 32768)
  if (action === "type") return typeof text === "string" && text.length > 0 && text.length <= 20 && !containsSecret(text) && !/\p{Cc}/u.test(text)
  if (action === "key") return keys.includes(key)
  return true
}

function message(text, isError = true) {
  return { result: { isError, content: [{ type: "text", text }] } }
}

export function computerSession(target, env) {
  if (hostProblem(target)) throw new Error("Use --computer local or a trusted Mac SSH destination.")
  let child, stream
  function close() {
    child?.stdout.destroy()
    child?.stdin.end()
    child?.kill()
    child = stream = undefined
  }
  function start() {
    const options = { env, stdio: ["pipe", "pipe", "ignore"] }
    const script = "exec /usr/bin/swift /dev/fd/3 3<<'SWIFT'\n" + desktop + "\nSWIFT"
    child = target === "local"
      ? spawn("/bin/sh", ["-c", script], options)
      : spawn("ssh", ["-T", "-oBatchMode=yes", "-oConnectTimeout=8", "-oForwardAgent=no", "--", target, shCommand(standardPlaces("everyplace"), script)], options)
    const current = child
    const ended = () => { if (child === current) close() }
    child.on("error", ended)
    child.stdin.on("error", ended)
    child.on("close", ended)
    stream = child.stdout[Symbol.asyncIterator]()
  }
  async function call(args) {
    if (!valid(args)) return message("Invalid computer action or arguments.")
    if (args.action === "stop") {
      close()
      return message("Stopped.", false)
    }
    if (!child && args.action !== "screenshot") return message("Request a screenshot first.")
    const timer = setTimeout(close, child ? 15000 : 60000)
    try {
      if (!child) start()
      child.stdin.write(JSON.stringify(args) + "\n")
      let line = ""
      while (!line.endsWith("\n")) {
        const { done, value } = await stream.next()
        if (done || line.length + value.length > 4000001) throw new Error()
        line += value.toString("ascii")
      }
      const result = line.trimEnd()
      if (["busy", "denied", "permissions"].includes(result)) close()
      if (result === "busy") return message("Another session controls this Mac.")
      if (result === "denied") return message("The Mac declined access. Do not retry without permission.")
      if (result === "permissions") return message("The Mac needs Screen Recording and Accessibility permissions.")
      if (args.action === "screenshot" && result.startsWith("/9j/") && /^[A-Za-z0-9+/]+=*$/.test(result))
        return { result: { content: [{ type: "image", mimeType: "image/jpeg", data: result }] } }
      if (args.action !== "screenshot" && result === "ok") return message("Sent.", false)
      throw new Error()
    } catch {
      close()
      return message("Computer session unavailable or expired. Check the Mac and verify any action before retrying.")
    } finally {
      clearTimeout(timer)
    }
  }
  return { tool, call, close }
}
