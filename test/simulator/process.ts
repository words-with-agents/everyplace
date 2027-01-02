import { AsyncLocalStorage } from "node:async_hooks"
import * as crypto from "node:crypto"
import * as nodeFs from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import type { Disk, Node } from "./disk.ts"

/**
 * Runs the real CLI inside a simulated computer. A loader hook gives the CLI and its dependencies another `node:fs`,
 * `node:sqlite`, clock, timers, random numbers and child processes. The CLI itself is not changed and takes no
 * parameter for this. One process runs at a time: `running` holds the one whose code this is, and nothing while the
 * server, a person or the world acts.
 */
export type Computer = {
  name: string
  home: string
  disk: Disk
  /** How far this computer's clock is from the real time, in milliseconds. */
  skew: number
  log: string[]
}

export type Answer = { status: number, text: string }

export type World = {
  /** The real time, in milliseconds. */
  now: number
  random: () => number
  /** Answers one request of `process`, or throws as `fetch` does when there is no answer. */
  request(process: Process, path: string, token: string | undefined, body: string): Promise<Answer>
}

/** What stopped a process. The CLI cannot recover from it: every later call of the process fails the same way. */
export class PowerCut extends Error {}

const running = new AsyncLocalStorage<Process | undefined>()
let world: World
let processes = 0

export const setWorld = (next: World) => { world = next }

/** Runs `work` as the server or the world, inside a request of the running process. */
export const outside = <T>(work: () => Promise<T>) => running.run(undefined, work)

export class Process {
  id = ++processes
  state: "running" | "waiting" | "ended" = "running"
  dead = false
  code: number | undefined
  error: Error | undefined
  computer: Computer
  watch: boolean
  startedAt = world.now
  timeOrigin: number
  databases = new Set<Database>()
  #turn: PromiseWithResolvers<void> | undefined
  #wake: (() => void) | undefined

  constructor(computer: Computer, main: Main, argv: string[], env: Record<string, string> = {}) {
    this.computer = computer
    this.watch = argv.includes("--watch")
    this.timeOrigin = world.now + computer.skew
    this.#start = async () => {
      try {
        this.code = await main(argv, {
          env: { EVERYPLACE_TEST_HOME: computer.home, EVERYPLACE_SERVER: "https://everyplace.test", PATH: "/usr/bin", ...env },
          log: (line: string) => { if (!this.dead) computer.log.push(line) },
          diskCheck: async () => undefined,
        })
      } catch (error) {
        this.error = error as Error
      }
      this.end()
    }
  }

  #start: () => Promise<void>

  /** Runs until the process ends or, for a watcher, until it waits for its next poll. */
  async run() {
    const { disk } = this.computer
    const { dev } = disk
    disk.dev = () => this.id
    this.#turn = Promise.withResolvers()
    this.state = "running"
    if (this.#wake) this.#wake()
    else void running.run(this, this.#start)
    await this.#turn.promise
    disk.closeAll()
    disk.dev = dev
    return this
  }

  /** The power goes: nothing this process does from here on happens. */
  kill() {
    this.dead = true
    for (const database of this.databases) database.drop()
    if (this.state === "waiting") this.state = "ended"
  }

  end() {
    this.state = "ended"
    for (const database of this.databases) database.drop()
    this.#turn?.resolve()
  }

  sleep(ms: number) {
    if (this.dead) {
      this.end()
      return new Promise(() => {})
    }
    if (!this.watch || ms < 5000) {
      world.now += ms
      return Promise.resolve()
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#wake = resolve
    this.state = "waiting"
    this.#turn!.resolve()
    return promise
  }
}

export type Main = (argv: string[], options: object) => Promise<number>

const alive = () => {
  const process = running.getStore()
  if (!process) throw new Error("No simulated process is running.")
  if (process.dead || process.state === "ended") throw new PowerCut("The process has ended.")
  return process
}

type Stored = { real: DatabaseSync, holder?: Database }
const stored = new WeakMap<Node, Stored>()

/** A SQLite file on a simulated disk: a real database per file, with the write lock two processes would share. */
class Database {
  #process: Process
  #at: Stored
  #path: string
  constructor(path: string, { readOnly = false } = {}) {
    this.#process = alive()
    this.#path = path
    const { disk } = this.#process.computer
    if (!readOnly) disk.writeFileSync(path, "", { flag: "a", mode: 0o644 })
    const node = disk.peek(path, true)
    if (!node) throw Object.assign(new Error("unable to open database file"), { code: "ERR_SQLITE_ERROR", errcode: 14 })
    if (!stored.has(node)) stored.set(node, { real: new DatabaseSync(":memory:") })
    this.#at = stored.get(node)!
    this.#process.databases.add(this)
  }

  exec(sql: string) {
    alive()
    if (/^\s*BEGIN/i.test(sql)) {
      if (this.#at.holder) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 })
      this.#at.real.exec(sql)
      this.#at.holder = this
      return
    }
    if (/^\s*COMMIT/i.test(sql)) this.#process.computer.disk.step({ call: "commit", path: this.#path, writes: true })
    this.#at.real.exec(sql)
    if (/^\s*(COMMIT|ROLLBACK)/i.test(sql)) this.#at.holder = undefined
  }

  prepare(sql: string) {
    alive()
    return this.#at.real.prepare(sql)
  }

  /** Ends the connection as the end of its process does: what was not committed is undone. */
  drop() {
    if (this.#at.holder === this) {
      this.#at.real.exec("ROLLBACK")
      this.#at.holder = undefined
    }
    this.#process.databases.delete(this)
  }

  close() {
    this.drop()
  }
}

const RealDate = Date
class SimulatedDate extends RealDate {
  constructor(...args: any[]) {
    if (args.length) super(...args as [number])
    else super(SimulatedDate.now())
  }

  static override now() {
    return world ? Math.floor(world.now + (running.getStore()?.computer.skew ?? 0)) : RealDate.now()
  }

  static override [Symbol.hasInstance](value: unknown) {
    return value instanceof RealDate
  }
}

const seededBytes = (size: number) => {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) bytes[i] = Math.floor(world.random() * 256)
  return bytes
}
const seededUuid = () => {
  const bytes = seededBytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") as `${string}-${string}-${string}-${string}-${string}`
}

const missing = () => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT", errno: -2 })
const refused = () => {
  const listeners = new Map<string, (error?: Error) => void>()
  const socket: Record<string, unknown> = {}
  for (const name of ["on", "once"]) socket[name] = (event: string, listener: (error?: Error) => void) => {
    listeners.set(event, listener)
    if (event === "error") queueMicrotask(() => listener(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })))
    return socket
  }
  for (const name of ["end", "write", "destroy", "setTimeout", "unref", "removeAllListeners", "setEncoding"]) socket[name] = () => socket
  return socket
}

const fsCall = (name: string) => {
  const real = (nodeFs as unknown as Record<string, unknown>)[name]
  if (typeof real !== "function" || /^[A-Z_]/.test(name)) return real
  if (!name.endsWith("Sync")) return () => { throw new Error(`The simulated disk has no ${name}.`) }
  const call = (path: unknown, ...rest: unknown[]) => {
    const process = alive()
    const at = path instanceof URL ? fileURLToPath(path) : path
    // The CLI reads its own files, such as package.json, from the real disk.
    if (typeof at === "string" && at.startsWith(root) && /^(read|exists|stat|lstat|realpath)/.test(name)) return (real as (...args: unknown[]) => unknown)(at, ...rest)
    const simulated = (process.computer.disk as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[name]
    if (!simulated) throw new Error(`The simulated disk has no ${name}.`)
    return simulated(at, ...rest)
  }
  return name === "realpathSync" ? Object.assign(call, { native: call }) : call
}

const root = fileURLToPath(new URL("../../", import.meta.url))
const provided: Record<string, Record<string, unknown>> = {
  "fs": Object.fromEntries(Object.keys(nodeFs).filter(name => name !== "default").map(name => [name, fsCall(name)])),
  "sqlite": { DatabaseSync: Database },
  "crypto": { ...crypto, randomUUID: seededUuid, randomBytes: seededBytes },
  "timers/promises": { setTimeout: (ms = 0) => running.getStore()!.sleep(ms), setImmediate: () => Promise.resolve() },
  "perf_hooks": { performance: { now: () => world.now - alive().startedAt, get timeOrigin() { return alive().timeOrigin } } },
  "os": {
    // Modules ask for these while they load. Every process shares them, so the load has to work even when the one that caused it has ended.
    homedir: () => running.getStore()!.computer.home, hostname: () => running.getStore()!.computer.name, cpus: () => [], loadavg: () => [0, 0, 0], tmpdir: () => "/tmp",
    availableParallelism: () => 8, totalmem: () => 16e9, freemem: () => 8e9, platform: () => "linux", arch: () => "x64", release: () => "1", uptime: () => 1, EOL: "\n",
    userInfo: () => ({ username: "person", uid: 1000 }), networkInterfaces: () => ({}), type: () => "Linux", constants: { signals: {} },
  },
  "child_process": {
    execFile: (...args: unknown[]) => queueMicrotask(() => (args.at(-1) as (error: Error) => void)(missing())),
    execFileSync: () => { throw missing() }, execSync: () => { throw missing() },
    spawnSync: () => ({ error: missing(), status: null, stdout: "", stderr: "" }), spawn: refused,
  },
  "net": { connect: refused, createConnection: refused },
  "http": { request: refused, get: refused },
  "link": { linkHost: () => ({ async tick() {}, async close() {} }) },
}

/** Loads the CLI in `folder`, with its own copy of everything the CLI keeps in memory. */
export async function loadCli(folder = new URL("../../cli/", import.meta.url)): Promise<Main> {
  // A module that loads while the CLI runs would arrive at an unpredictable moment.
  await Promise.all(install().map(url => import(url)))
  const { main } = await import(new URL(`src/main.mjs?simulated=${++copies}`, folder).href)
  return main
}
let copies = 0

let installed: string[] | undefined
function install() {
  if (installed) return installed
  const modules = new Map(Object.entries(provided).map(([name, exports]) => {
    // What is not simulated is there as undefined, so that a use of it fails loudly.
    const names = Object.keys({ ...process.getBuiltinModule(name), ...exports }).filter(key => key !== "default" && /^[A-Za-z_$][\w$]*$/.test(key))
    const source = `const all = globalThis.everyplaceSimulator[${JSON.stringify(name)}]; export default all; export const { ${names.join(", ")} } = all`
    return [name, "data:text/javascript," + encodeURIComponent(source)]
  }))
  // Work a process left behind when it ended.
  process.on("unhandledRejection", (error) => { if (!(error instanceof PowerCut)) throw error })
  Object.assign(globalThis, { everyplaceSimulator: provided, Date: SimulatedDate })
  installed = [...modules.values()]
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: seededUuid })
  Object.defineProperty(globalThis.crypto, "getRandomValues", { value: (array: Uint8Array) => {
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(seededBytes(array.byteLength))
    return array
  } })
  globalThis.fetch = async (input, init) => {
    const process = alive()
    const url = new URL(input as string | URL)
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "")
    const answer = await outside(() => world.request(process, url.pathname, token, String(init?.body)))
    alive()
    return new Response(answer.text, { status: answer.status, headers: { "content-type": "application/json" } })
  }
  const resolved = new Map<string, ReturnType<Parameters<typeof registerHooks>[0]["resolve"] & {}>>()
  registerHooks({
    resolve(specifier, context, next) {
      const copy = context.parentURL?.match(/[?&]simulated=(\w+)$/)?.[1]
      if (!copy) return next(specifier, context)
      const key = `${specifier}\0${context.parentURL}`
      const hit = resolved.get(key)
      if (hit) return hit
      const builtin = specifier === "./link.mjs" && context.parentURL!.includes("/src/main.mjs?") ? "link" : specifier.replace(/^node:/, "")
      const module = modules.get(builtin)
      let result
      if (module) result = { url: context.conditions?.includes("require") ? `file:///simulated/${builtin}.cjs` : module }
      else {
        result = next(specifier, context)
        // A dependency keeps nothing of one computer in memory, so every copy of the CLI shares it.
        if (result.url.startsWith("file:") && result.format !== "commonjs" && result.format !== "json")
          result = { ...result, url: `${result.url}?simulated=${/\/node_modules\/|\/packages\//.test(result.url) ? "shared" : copy}` }
      }
      result = { ...result, shortCircuit: true }
      resolved.set(key, result)
      return result
    },
    load(url, context, next) {
      const name = url.match(/^file:\/\/\/simulated\/(.+)\.cjs$/)?.[1]
      return name ? { format: "commonjs", source: `module.exports = globalThis.everyplaceSimulator[${JSON.stringify(name)}]`, shortCircuit: true } : next(url, context)
    },
  })
  return installed
}
