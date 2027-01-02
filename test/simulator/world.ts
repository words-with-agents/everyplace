import { createHash } from "node:crypto"
import { registerHooks } from "node:module"
import { drizzle } from "drizzle-orm/node-sqlite"
import { deleteItem, removeMachine, requestDoctor, requestSync, saveItem, setSkillTarget, type Db } from "../../server/utils/everyplace.ts"
import { pairingRoutes, privateWorkspaces, testD1 } from "../helpers.ts"
import { Disk, diskError, type Step, TornWrite } from "./disk.ts"
import { type Answer, type Computer, type Main, outside, PowerCut, Process, setWorld, type World } from "./process.ts"

/**
 * One small world: two accounts, their profiles, a few computers and what happens to them in `days` days. It runs the
 * real CLI against the real device routes and checks five promises:
 * 1. No file of a person is deleted or overwritten without a copy.
 * 2. Every computer that can connect ends with the same revision and the files of that revision.
 * 3. A removed computer receives nothing more, and no computer receives what belongs to another account.
 * 4. What is in one profile never appears in another.
 * 5. `unpair` leaves the computer as it was.
 * Everything comes from the seed, so the same options always give the same `trace`.
 */
export type Options = {
  seed: number
  days: number
  computers: number
  cli: Main
  /** The CLI some computers still run until they upgrade. What it does after a crash cannot be fixed any more, so it has none. */
  previous?: Main
  /**
   * Adds a skill of the person that says the same as the profile's, a note in the first line of Everyplace's block, a
   * file saved or a folder linked elsewhere while a sync writes, and more power cuts right before a sync notes what it
   * did. They have their own dice, so a seed without them gives what it always gave.
   */
  stories?: boolean
}

export class Broken extends Error {
  promise: number
  constructor(promise: number, message: string) {
    super(message)
    this.promise = promise
  }
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const BLOCK = /<!-- everyplace:begin[^\n]*-->\n[\s\S]*?<!-- everyplace:end -->\n?/
const NAMES = ["deploy", "review", "notes", "release", "triage", "docs", "metrics", "backup"]

type Item = { id: string, kind: "skill" | "instruction" | "script" | "connection", name: string, body: string, version: number, files?: Record<string, string> }
type Space = { id: string, name: string, userId: string, items: Map<string, Item> }
type Pairing = { machineId: string, space: Space, skillsOnly: boolean, removed: boolean }
/** Something a person put on a computer. `store` marks a change in Everyplace's folder. They remove `folder` as a whole. */
type Own = { data?: Buffer, target?: string, store?: boolean, adoptable?: boolean, folder?: string }
/** A person's own text in an agent's instruction file. `edited` is a block of Everyplace the person changed. */
type Text = { text: string, exists: boolean, touched: boolean, removed?: boolean, edited?: string }

class Machine implements Computer {
  name: string
  home: string
  data: string
  store: string
  disk: Disk
  skew = 0
  log: string[] = []
  steps = 0
  lastSteps = 60
  own = new Map<string, Own>()
  /** The version of each file after a second `sync` overtook the one that runs. */
  newest?: { installed: Map<string, number>, removed: string[] }
  /** What the person deleted since the last "Sync now". Everyplace only puts it back then, or when it changes. */
  gone = new Set<string>()
  /** Links of the person that Everyplace may replace with its own. `unpair` puts them back, also where the person has since deleted what was there. */
  linked = new Map<string, string>()
  texts = new Map<string, Text>()
  watcher?: Process
  token?: string
  wanted?: { space: Space, skillsOnly: boolean }
  old = false
  adopts: boolean
  disconnecting = false
  offlineUntil = 0
  full = false
  read = new Set<string>()
  interrupt?: { at: number, what: "edit" | "crash" | "full" }
  constructor(name: string, adopts: boolean, now: () => number) {
    this.name = name
    this.adopts = adopts
    this.home = `/home/${name}`
    this.data = `${this.home}/.local/share/everyplace`
    this.store = `${this.data}/workspace`
    this.disk = new Disk(() => BigInt(Math.floor((now() + this.skew) * 1000)) * 1000n)
  }

  /** Runs `work` as the person, which no fault interrupts. */
  person<T>(work: (disk: Disk) => T) {
    const { step } = this.disk
    this.disk.step = () => {}
    try {
      return work(this.disk)
    } finally {
      this.disk.step = step
    }
  }

  get folders() {
    return [`${this.home}/.claude/skills`, `${this.home}/.agents/skills`, ...this.disk.peek(`${this.home}/.gemini`) ? [`${this.home}/.gemini/config/skills`] : []]
  }

  /** Whether the person has something of their own at `path`, in it or on the way to it. */
  owns(path: string) {
    for (const own of this.own.keys()) if (own === path || own.startsWith(`${path}/`) || path.startsWith(`${own}/`)) return true
    return false
  }
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const loose = (text: string) => text.replace(/(\r?\n)+/g, "\n").trim()
const texts = (text: string) => [...text.matchAll(/(?:\[\[profile:|https:\/\/mcp\.test\/)([\w-]+)[:/]/g)].map(match => match[1]!)

type Route = { fetch(request: Request): Promise<Response> }
const server: { db?: Db, sync?: Route, unpair?: Route } = {}

/** The device routes as Nitro serves them, on the database of the world that runs. */
async function routes() {
  if (server.sync) return
  Object.assign(globalThis, { everyplaceDatabase: new Proxy({}, { get: (_, key) => Reflect.get(server.db!, key) }) })
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "vite-hub/database") return { url: "data:text/javascript,export const db = globalThis.everyplaceDatabase", shortCircuit: true }
      if (specifier === "vite-hub/env") return { url: "data:text/javascript,export const useServerEnv = () => ({ everyplace: {} })", shortCircuit: true }
      return next(specifier.startsWith(".") && context.parentURL?.includes("/server/") && !/\.\w+$/.test(specifier) ? `${specifier}.ts` : specifier, context)
    },
  })
  server.sync = (await import("../../server/api/device/sync.post.ts")).default as unknown as Route
  server.unpair = (await import("../../server/api/device/unpair.post.ts")).default as unknown as Route
}

export async function runWorld(options: Options) {
  await routes()
  const world = new Everyplace(options)
  await world.start()
  let broken: Broken | undefined
  try {
    await world.run()
  } catch (error) {
    if (!(error instanceof Broken)) throw Object.assign(error as Error, { events: world.events.slice(-30) })
    broken = error
  }
  return { broken, trace: world.trace.digest("hex").slice(0, 16), count: world.count, events: world.events, day: world.day }
}

class Everyplace implements World {
  now = Date.UTC(2026, 0, 1)
  random: () => number
  dice: () => number
  options: Options
  events: string[] = []
  trace = createHash("sha256")
  count: Record<string, number> = {}
  machines: Machine[] = []
  spaces: Space[] = []
  tokens = new Map<string, Pairing>()
  db!: Db
  sqlite!: ReturnType<typeof testD1>["sqlite"]
  pairing!: ReturnType<typeof pairingRoutes>
  queue: { at: number, order: number, run: () => Promise<void> }[] = []
  order = 0
  /** No new fault starts. */
  calm = false
  /** Set while something happens in the middle of a request, so that nothing happens in the middle of that. */
  nested = false
  between?: () => Promise<void>
  serial = 0
  start0 = this.now

  constructor(options: Options) {
    this.options = options
    this.random = seeded(options.seed)
    this.dice = seeded(options.seed ^ 0x5EED)
  }

  get day() { return Math.floor((this.now - this.start0) / DAY) }
  chance(probability: number) { return this.random() < probability }
  pick<T>(from: readonly T[]) { return from[Math.floor(this.random() * from.length)]! }
  add(name: string) { this.count[name] = (this.count[name] ?? 0) + 1 }

  note(line: string) {
    this.trace.update(line)
    this.events.push(`day ${this.day} ${new Date(this.now).toISOString().slice(11, 23)} ${line}`)
    if (this.events.length > 4000) this.events.splice(0, 2000)
  }

  later(after: number, run: () => Promise<void>) {
    this.queue.push({ at: this.now + after, order: ++this.order, run })
  }

  /** Runs `event` again and again, on average every `mean`. */
  often(mean: number, event: () => Promise<void>) {
    this.later(-Math.log(1 - this.random()) * mean, async () => {
      await event()
      this.often(mean, event)
    })
  }

  async start() {
    setWorld(this)
    const { db, sqlite } = testD1(async () => {
      const { between } = this
      this.between = undefined
      await between?.()
    })
    this.db = db
    this.sqlite = sqlite
    this.pairing = pairingRoutes(drizzle({ client: sqlite }) as unknown as Db)
    server.db = db
    for (const userId of ["ana", "bo"]) {
      for (const { id, name } of await privateWorkspaces(db, userId)) {
        const space: Space = { id, name, userId, items: new Map() }
        this.spaces.push(space)
        for (let i = 0; i < 6; i++) await this.write(space)
        this.often(1.5 * DAY, () => this.write(space))
      }
    }
    for (let i = 0; i < this.options.computers; i++) await this.addMachine(i)
    this.often(7 * DAY, () => this.settle())
    if (this.options.stories) this.story()
  }

  // The stories

  story() {
    this.later(-Math.log(1 - this.dice()) * DAY, async () => {
      const machine = this.machines[Math.floor(this.dice() * this.machines.length)]!
      const pairing = machine.token && this.tokens.get(machine.token)
      if (pairing && !pairing.removed) {
        if (this.dice() < 0.5) await this.sameSkill(machine, pairing.space)
        else this.noteInBlock(machine)
      }
      this.story()
    })
  }

  /** The profile gets a skill, and the person already has the same text in that folder, with a file of theirs. */
  async sameSkill(machine: Machine, space: Space) {
    const name = `same-${++this.serial}`
    const body = `---\nname: ${name}\n---\n[[profile:${space.id}:${String(++this.serial).padStart(6, "0")}]]\n`
    const files = { "reference.md": `[[profile:${space.id}:${++this.serial}]]\n` }
    const saved = await saveItem(this.db, space.userId, space.id, { kind: "skill", name, body })
    this.sqlite.prepare("UPDATE items SET files = ? WHERE id = ?").run(JSON.stringify(files), saved.id)
    space.items.set(saved.id, { id: saved.id, kind: "skill", name, body, version: saved.version, files })
    const folder = `${machine.store}/skills/${name}`
    this.put(machine, `${folder}/SKILL.md`, body, { store: true, folder })
    this.put(machine, `${folder}/private.md`, `[[person:${++this.serial}]]\n`, { store: true, folder })
    this.add("same skill")
    this.note(`${space.userId}/${space.name} saves skill ${name}, which ${machine.name} already has with a private file`)
    this.later(this.dice() * 30 * DAY, async () => {
      if (!space.items.delete(saved.id)) return
      await deleteItem(this.db, space.userId, space.id, saved.id)
      this.note(`${space.userId}/${space.name} deletes skill ${name}`)
    })
  }

  noteInBlock(machine: Machine) {
    for (const [path, text] of machine.texts) {
      const current = machine.disk.peek(path)?.data.toString("latin1") ?? ""
      const block = current.match(BLOCK)?.[0]
      if (!block || text.edited) continue
      text.edited = block.replace(" -->\n", ` [[person:${++this.serial}]] -->\n`)
      machine.person(disk => disk.writeFileSync(path, Buffer.from(current.replace(block, () => text.edited!), "latin1")))
      text.touched = true
      machine.newest = undefined
      this.add("note in the block")
      return this.note(`person at ${machine.name} writes in the first line of the block in ${path}`)
    }
  }

  /** The person saves a file of a skill, or links its folder elsewhere, as Everyplace is about to write a file there. */
  draft(machine: Machine, folder: string, file: string) {
    machine.newest = undefined
    if (this.dice() < 0.5 && !machine.owns(folder)) {
      const elsewhere = `${machine.home}/projects/draft-${++this.serial}`
      this.put(machine, `${elsewhere}/${file}`, `[[person:${this.serial}]]\n`)
      machine.person(disk => disk.rmSync(folder, { recursive: true }))
      this.link(machine, folder, elsewhere)
      Object.assign(machine.own.get(folder)!, { store: true })
    } else this.put(machine, `${folder}/${file}`, `[[person:${++this.serial}]]\n`, { store: true })
    this.add("draft")
    this.note(`person at ${machine.name} saves ${file} in ${folder} while a sync writes there`)
  }

  async run() {
    const end = this.start0 + this.options.days * DAY
    while (true) {
      let first = 0
      for (let i = 1; i < this.queue.length; i++) {
        const a = this.queue[i]!, b = this.queue[first]!
        if (a.at < b.at || (a.at === b.at && a.order < b.order)) first = i
      }
      const event = this.queue[first]!
      if (event.at > end) break
      this.queue[first] = this.queue.at(-1)!
      this.queue.pop()
      this.now = Math.max(this.now, event.at)
      await event.run()
    }
    this.now = Math.max(this.now, end)
    // Finish pending commands with connectivity and disk space restored.
    await this.quietly(async () => {
      for (const machine of this.machines) {
        machine.offlineUntil = 0
        machine.full = false
        machine.interrupt = undefined
        if (machine.disconnecting) {
          this.stop(machine)
          await this.unpair(machine)
          if (machine.disconnecting) throw new Broken(5, `${machine.name} cannot finish unpairing`)
        }
        if (!machine.token && !machine.disk.peek(`${machine.data}/config.json`)) {
          this.stop(machine)
          await this.pair(machine)
          if (!machine.token || !this.tokens.has(machine.token)) throw new Broken(2, `${machine.name} cannot pair`)
        }
      }
    })
    if (!this.machines.some(machine => machine.token && this.tokens.has(machine.token))) throw new Broken(2, "No computer could pair")
    await this.settle()
  }

  // The people who write in Everyplace

  body(space: Space, kind: Item["kind"], name: string) {
    const text = `[[profile:${space.id}:${String(++this.serial).padStart(6, "0")}]]`
    if (kind === "connection") return `https://mcp.test/${space.id}/${this.serial}`
    if (kind === "script") return `#!/bin/sh\n# ${text}\n`
    // Half of the texts have the same length as the one before, which is what a check by size misses.
    const more = this.chance(0.5) ? "" : `${"more ".repeat(Math.floor(this.random() * 40))}\n`
    return kind === "skill" ? `---\nname: ${name}\ndescription: How to ${name}\n---\n\n${text}\n${more}` : `Always ${name}. ${text}\n${more}`
  }

  async write(space: Space) {
    const items = [...space.items.values()]
    const save = async (item: Omit<Item, "id" | "version"> & { id?: string, version?: number }) => {
      const { files: _, ...input } = item
      const saved = await saveItem(this.db, space.userId, space.id, input)
      space.items.set(saved.id, { ...item, id: saved.id, version: saved.version })
      this.note(`${space.userId}/${space.name} saves ${item.kind} ${item.name}`)
    }
    const what = this.random()
    if (items.length < 6 || what < 0.2) {
      const kind = this.pick(["skill", "skill", "skill", "instruction", "script", "connection"] as const)
      const name = this.pick(NAMES)
      if (items.some(item => item.kind === kind && item.name === name)) return
      return save({ kind, name, body: this.body(space, kind, name) })
    }
    const item = this.pick(items)
    if (what < 0.3) {
      await deleteItem(this.db, space.userId, space.id, item.id)
      space.items.delete(item.id)
      return this.note(`${space.userId}/${space.name} deletes ${item.kind} ${item.name}`)
    }
    if (what < 0.4 && item.kind === "skill") {
      const files = item.files && this.chance(0.3) ? {} : Object.fromEntries(["reference.md", "steps/one.md", "steps/two.md"].filter(() => this.chance(0.6)).map(file => [file, `${file} [[profile:${space.id}:${++this.serial}]]\n`]))
      this.sqlite.prepare("UPDATE items SET files = ? WHERE id = ?").run(JSON.stringify(files), item.id)
      item.files = files
      return this.note(`${space.userId}/${space.name} publishes ${item.name} with ${Object.keys(files).join(" ") || "no files"}`)
    }
    if (what < 0.55) return this.target(space, item)
    if (what < 0.58) return void await requestDoctor(this.db, space.userId, space.id)
    return save({ ...item, body: this.body(space, item.kind, item.name) })
  }

  async target(space: Space, item: Item) {
    const pairings = [...this.tokens.values()].filter(pairing => pairing.space === space && !pairing.removed)
    if (!pairings.length || item.kind === "script") return
    const { machineId } = this.pick(pairings)
    const agent = this.pick(["claude", "codex"] as const)
    const enabled = this.chance(0.5)
    try {
      await setSkillTarget(this.db, space.userId, space.id, machineId, { itemId: item.id, agent, enabled })
      this.note(`${space.userId}/${space.name} turns ${item.name} ${enabled ? "on" : "off"} for ${agent}`)
    } catch (error) {
      if ((error as { status?: number }).status !== 409) throw error
    }
  }

  async remove(machine: Machine) {
    const pairing = machine.token && this.tokens.get(machine.token)
    if (!pairing || pairing.removed) return
    await removeMachine(this.db, pairing.space.userId, pairing.space.id, pairing.machineId)
    pairing.removed = true
    this.add("removed")
    this.note(`${pairing.space.userId} removes ${machine.name}`)
  }

  // The network and the server

  async serve(path: string, token: string | undefined, body: string): Promise<Answer> {
    const route = path === "/api/device/sync" ? server.sync : path === "/api/device/unpair" ? server.unpair : undefined
    const response = await route!.fetch(new Request(`https://everyplace.test${path}`, {
      method: "POST", body, headers: { "content-type": "application/json", ...token && { authorization: `Bearer ${token}` } },
    }))
    return { status: response.status, text: await response.text() }
  }

  /** Sends one request to the server and checks what comes back. */
  async request(process: Process, path: string, token: string | undefined, body: string): Promise<Answer> {
    try {
      return await this.send(process, path, token, body)
    } catch (error) {
      // The CLI would take it for a network error and try again.
      if (error instanceof Broken) this.broken ??= error
      throw error
    }
  }
  broken?: Broken

  async answer(machine: Machine, path: string, token: string | undefined, body: string): Promise<Answer> {
    if (path === "/api/auth/device/code" || path === "/api/device/pair") {
      const { space, skillsOnly } = machine.wanted!
      if (path.endsWith("/code")) this.pairing.approve(space.userId, space.id, skillsOnly)
      const paired = await this.pairing.route(new URL(`https://everyplace.test${path}`), JSON.parse(body)) as { token?: string, machineId: string, workspaceId: string }
      if (paired.token) {
        this.tokens.set(paired.token, { machineId: paired.machineId, space, skillsOnly, removed: false })
        if (paired.workspaceId !== space.id) throw new Broken(4, `${machine.name} was approved for ${space.name} and got another profile`)
      }
      return { status: 200, text: JSON.stringify(paired) }
    }
    if (/\[\[(profile|person):/.test(body)) throw new Broken(4, `${machine.name} sends the text of a file to the server`)
    const pairing = this.tokens.get(token!)!
    const removed = pairing.removed
    const answer = await this.serve(path, token, body)
    this.add(`answer ${answer.status}`)
    const profiles = texts(answer.text)
    if (removed && (answer.status !== 401 || profiles.length)) throw new Broken(3, `${machine.name} was removed and got ${answer.status} with ${profiles.length} texts`)
    for (const id of profiles) {
      if (id === pairing.space.id) continue
      const from = this.spaces.find(space => space.id === id)!
      throw new Broken(from.userId === pairing.space.userId ? 4 : 3, `${machine.name} is in ${pairing.space.userId}/${pairing.space.name} and got a text of ${from.userId}/${from.name}`)
    }
    if (answer.status === 401 ? !pairing.removed : ![200, 503].includes(answer.status)) throw new Broken(2, `${machine.name} is paired and got ${answer.status} ${answer.text.slice(0, 200)}`)
    if (path.endsWith("/unpair") && answer.status === 200) pairing.removed = true
    return answer
  }

  async send(process: Process, path: string, token: string | undefined, body: string): Promise<Answer> {
    const machine = process.computer as Machine
    this.add("request")
    this.now += 20 + this.random() * 200
    if (this.now < machine.offlineUntil) throw new TypeError("fetch failed")
    const quiet = this.calm || this.nested
    const fault = quiet || !this.chance(0.08) ? "" : this.pick(["before", "between", "after", "lost", "no answer", "error", "cut", "twice"])
    if (!fault) {
      const answer = await this.answer(machine, path, token, body)
      // Two syncs can only cross while an answer that has something to apply is on its way.
      if (!quiet && answer.text.includes('"items":[') && this.chance(0.3)) {
        this.add("request overtaken")
        await this.meanwhile(process)
      }
      return answer
    }
    this.add(`request ${fault}`)
    this.note(`${machine.name} ${path.split("/").at(-1)} ${fault}`)
    if (fault === "lost") throw new TypeError("fetch failed")
    if (fault === "error") return { status: this.pick([500, 502, 503]), text: "<html>Bad gateway</html>" }
    if (fault === "before") await this.meanwhile(process)
    // The hook runs before each database request. Let the first one finish.
    if (fault === "between") this.between = async () => {
      this.between = () => this.meanwhile(process, true)
    }
    let answer: Answer
    try {
      answer = await this.answer(machine, path, token, body)
    } finally {
      this.between = undefined
    }
    if (fault === "twice") {
      const again = await this.answer(machine, path, token, body)
      if (this.chance(0.5)) answer = again
    }
    if (fault === "after") await this.meanwhile(process)
    if (fault === "no answer") throw new TypeError("terminated")
    if (fault === "cut") return { status: answer.status, text: answer.text.slice(0, Math.floor(answer.text.length * this.random())) }
    return answer
  }

  /** Something else happens while a request of `process` is on its way or, with `server`, inside the server. */
  async meanwhile(process: Process, server = false) {
    const machine = process.computer as Machine
    const pairing = machine.token && this.tokens.get(machine.token)
    this.nested = true
    try {
      await outside(async () => {
        const what = this.random()
        if (what < 0.15) return this.remove(machine)
        if (what < 0.55 || server) return this.write(pairing ? pairing.space : this.pick(this.spaces))
        if (what < 0.7) return this.edit(machine)
        if (!process.watch || !pairing) return
        if (what < 0.9) {
          // Another `sync` gets something newer while this one waits.
          await this.write(pairing.space)
          const before = this.versions(machine)
          const { code } = await this.command(machine, ["sync", ...this.adopting(machine)])
          if (code === 0) {
            const installed = this.versions(machine)
            machine.newest = { installed, removed: [...before.keys()].filter(path => !installed.has(path)) }
          }
        }
        else await this.unpair(machine)
      })
    } finally {
      this.nested = false
    }
  }

  // The computers

  async addMachine(index: number) {
    const machine = new Machine(`c${index}`, this.chance(0.4), () => this.now)
    this.machines.push(machine)
    machine.old = Boolean(this.options.previous) && this.chance(0.4)
    machine.skew = this.chance(0.7) ? 0 : (this.random() - 0.5) * 2 * DAY
    const { home } = machine
    machine.person((disk) => {
      for (const folder of [".claude", ".codex", ".gemini"]) if (this.chance(0.7)) disk.mkdirSync(`${home}/${folder}`, { recursive: true })
      disk.mkdirSync(`${home}/projects`, { recursive: true })
      for (const file of [".claude/CLAUDE.md", ".codex/AGENTS.md", ".gemini/GEMINI.md"]) {
        const path = `${home}/${file}`
        const text: Text = { text: "", exists: false, touched: false }
        machine.texts.set(path, text)
        if (!disk.peek(path.slice(0, path.lastIndexOf("/"))) || this.chance(0.3)) continue
        if (this.chance(0.15)) {
          // Kept in a repository of dotfiles and linked from there.
          const kept = `${home}/dotfiles/${file.split("/")[1]}`
          this.put(machine, kept, `my rules [[person:${++this.serial}]]\n`)
          this.link(machine, path, kept)
          machine.texts.delete(path)
          continue
        }
        text.exists = true
        text.text = this.pick(["", "my rules", "my rules\n", "# Mine\n\nmy rules\n\n", "# Mine\r\n\r\nmy rules\r\n", "# M\u00eda\n\nreglas en espa\u00f1ol\n"])
        if (text.text && this.chance(0.9)) text.text = `[[person:${++this.serial}]]\n${text.text}`
        // One in ten was saved in Latin-1, which is not valid UTF-8. The others are.
        if (machine.old || !this.chance(0.1)) text.text = Buffer.from(text.text).toString("latin1")
        disk.writeFileSync(path, Buffer.from(text.text, "latin1"))
      }
    })
    for (let i = 0; i < 4; i++) if (this.chance(0.5)) this.ownSkill(machine)
    machine.disk.step = step => this.step(machine, step)
    this.often(6 * HOUR, () => this.poll(machine))
    this.often(4 * DAY, async () => this.edit(machine))
    this.often(60 * DAY, async () => {
      machine.skew += (this.random() - 0.5) * this.pick([HOUR, DAY, 800 * DAY])
      this.add("clock jump")
      this.note(`${machine.name} clock is now ${Math.round(machine.skew / 1000)} s off`)
    })
    this.often(60 * DAY, async () => this.offline(machine, this.random() * 20 * DAY))
    this.often(250 * DAY, () => this.remove(machine))
    this.often(90 * DAY, () => this.unpair(machine))
    this.often(120 * DAY, async () => {
      if (!machine.old) return
      machine.old = false
      this.stop(machine)
      this.add("upgrade")
      this.note(`${machine.name} upgrades`)
    })
    if (index === 0) this.later((0.1 + this.random() * 0.2) * 365 * DAY, async () => this.offline(machine, 183 * DAY))
  }

  offline(machine: Machine, time: number) {
    machine.offlineUntil = Math.max(machine.offlineUntil, this.now + time)
    this.add(time > 180 * DAY ? "offline half a year" : "offline")
    this.note(`${machine.name} is offline for ${Math.round(time / HOUR)} h`)
  }

  stop(machine: Machine) {
    machine.watcher?.kill()
    machine.watcher = undefined
  }

  adopting(machine: Machine) {
    return machine.adopts ? ["--adopt-links-from", `${machine.home}/other-manager`] : []
  }

  /** Before every disk call of a running process. */
  step(machine: Machine, step: Step) {
    this.now += 0.02
    machine.steps++
    const stories = this.options.stories && !this.calm && !this.nested && !machine.old
    if (stories && step.call === "rename" && step.path.endsWith("/.everyplace-manifest.json") && this.dice() < 0.1) machine.interrupt = { at: 0, what: "crash" }
    if (machine.interrupt && machine.steps >= machine.interrupt.at) {
      const { what } = machine.interrupt
      if (what === "edit") {
        machine.interrupt = undefined
        this.edit(machine, machine.read)
      }
      if (what === "full") {
        machine.interrupt = undefined
        machine.full = true
        this.add("disk full")
        this.note(`${machine.name} disk is full`)
      }
      if (what === "crash" && step.writes) {
        machine.interrupt = undefined
        this.add("crash")
        this.note(`${machine.name} loses power at ${step.call} ${step.path.split("/").at(-1)}`)
        this.running!.kill()
        const error = new PowerCut("The power is off.")
        throw step.bytes ? new TornWrite(Math.floor(this.random() * step.bytes), error) : error
      }
    }
    const drafted = stories && step.call === "open" && step.writes && step.path.match(/^(.*\/workspace\/skills\/[^/]+)\/(.*)\.everyplace-[^/]+$/)
    if (drafted && this.dice() < 0.02) this.draft(machine, drafted[1]!, drafted[2] ? `${drafted[2]}one.md` : "SKILL.md")
    machine.read.add(step.path)
    if (machine.full && step.writes && !["unlink", "rmdir", "rename", "chmod", "fchmod"].includes(step.call)) {
      if (step.bytes) throw new TornWrite(Math.floor(this.random() * step.bytes), diskError("ENOSPC", "write"))
      if (["mkdir", "symlink", "commit"].includes(step.call)) throw diskError("ENOSPC", step.call, step.path)
    }
  }
  running?: Process

  /** Runs `process` until it ends or waits, with a fault now and then, and checks the person's files. */
  async go(machine: Machine, process: Process) {
    const before = this.running
    const { steps } = machine
    this.running = process
    machine.read = new Set()
    if (!this.calm && !this.nested && this.chance(0.05)) machine.interrupt = { at: steps + 1 + Math.floor(this.random() * machine.lastSteps * 1.2), what: machine.old ? "edit" : this.pick(["edit", "edit", "crash", "crash", "full"]) }
    const failing = machine.interrupt && machine.interrupt.what !== "edit"
    try {
      await process.run()
    } finally {
      this.running = before
      if (!failing) machine.interrupt = undefined
    }
    if (this.broken) throw this.broken
    machine.lastSteps = Math.max(40, machine.steps - steps)
    this.trace.update(`${machine.name} ${process.state} ${process.code} ${machine.steps} ${this.now}`)
    if (process.error && !process.dead) this.note(`${machine.name} fails: ${process.error.message}`)
    this.checkPerson(machine)
    if (this.nested) return
    if (machine.newest) {
      const now = this.versions(machine)
      for (const path of machine.newest.removed) if (now.has(path)) throw new Broken(2, `${machine.name} restored a deleted ${path}`)
      for (const [path, version] of machine.newest.installed) if ((now.get(path) ?? -1) < version) throw new Broken(2, `${machine.name} went back to an older ${path}`)
      machine.newest = undefined
    }
    if (failing && !machine.interrupt) this.later(10 * 60_000, () => this.quietly(() => this.catchUp([machine])))
    machine.interrupt = undefined
  }

  versions(machine: Machine) {
    return new Map([...machine.disk.walk(machine.store)].flatMap<readonly [string, number]>(([path, node]) => {
      if (path === `${machine.store}/connections.json`) {
        const rows: { name: string, url: string }[] = JSON.parse(node.data.toString())
        return rows.map(row => [`${path}/${row.name}`, Number(row.url.split("/").at(-1))] as const)
      }
      const version = node.kind === "file" && node.data.toString().match(/\[\[profile:[\w-]+:(\d+)\]\]/)?.[1]
      return version ? [[path, +version] as const] : []
    }))
  }

  async command(machine: Machine, argv: string[]) {
    const lines = machine.log
    machine.log = []
    const process = new Process(machine, machine.old ? this.options.previous! : this.options.cli, argv)
    this.add(argv[0]!)
    await this.go(machine, process)
    this.note(`${machine.name} ran ${argv[0]}: ${process.dead ? "cut" : process.error ? "failed" : process.code}`)
    machine.log = lines
    return process
  }

  async poll(machine: Machine) {
    if (this.chance(0.3)) machine.full = false
    if (!machine.token) return void (this.chance(0.3) && await this.pair(machine))
    if (!machine.watcher) {
      machine.watcher = new Process(machine, machine.old ? this.options.previous! : this.options.cli, ["sync", "--watch", ...this.adopting(machine)])
      this.note(`${machine.name} starts watching`)
    }
    const { watcher, token } = machine
    this.add("poll")
    const lines: string[] = machine.log = []
    await this.go(machine, watcher)
    if (watcher.state === "ended") {
      machine.watcher = undefined
      // Whoever keeps it running, such as systemd, starts it again for the new pairing.
      if (lines.at(-1) === "Pairing changed. Sync stopped.") this.add("restart")
      else if (!watcher.dead) {
        this.note(`${machine.name} stops watching: ${watcher.error?.message ?? watcher.code}`)
        if (watcher.error || !this.tokens.get(token)?.removed) throw new Broken(2, `${machine.name} is paired and its watcher stopped: ${watcher.error?.message ?? watcher.code} ${lines.slice(-3).join(" | ")}`)
        if (!machine.token) return this.checkClean(machine)
        // The person sees it was removed and disconnects this computer.
        this.later(this.random() * 5 * DAY, () => this.unpair(machine))
      }
    }
    if (this.chance(0.15)) this.later(30_000, () => this.poll(machine))
  }

  async pair(machine: Machine) {
    // Mostly the same person, who moves the computer from one of their profiles to the other.
    machine.wanted ??= { space: this.pick(this.spaces), skillsOnly: false }
    const { userId } = machine.wanted.space
    machine.wanted = { space: this.pick(this.chance(0.8) ? this.spaces.filter(space => space.userId === userId) : this.spaces), skillsOnly: this.chance(0.1) }
    await this.command(machine, ["pair", ...machine.wanted.skillsOnly ? ["--skills-only"] : []])
    const config = machine.disk.peek(`${machine.data}/config.json`)
    machine.token = config ? this.parse(machine, config.data).token : undefined
    if (machine.token) this.note(`${machine.name} is in ${machine.wanted.space.userId}/${machine.wanted.space.name}`)
  }

  parse(machine: Machine, data: Buffer) {
    try {
      return JSON.parse(data.toString())
    } catch {
      throw new Broken(2, `${machine.name} has a config.json that no command can read`)
    }
  }

  async unpair(machine: Machine) {
    if (!machine.token) return
    if (this.chance(0.5)) this.stop(machine)
    machine.disconnecting = true
    const process = await this.command(machine, ["unpair"])
    if (process.code !== 0) return void this.later(this.random() * DAY, () => this.unpair(machine))
    machine.disconnecting = false
    machine.token = undefined
    // Unpairing took away what the sync that is still waiting should have kept.
    machine.newest = undefined
    this.checkClean(machine)
  }

  // The person at the computer

  put(machine: Machine, path: string, text: string, own: Own = {}) {
    machine.person((disk) => {
      const node = disk.peek(path)
      disk.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true })
      if (node && this.chance(0.5)) {
        // Many editors write another file and rename it.
        disk.writeFileSync(`${path}~`, text, { mode: node.mode })
        disk.renameSync(`${path}~`, path)
      } else disk.writeFileSync(path, text)
    })
    machine.own.set(path, { ...own, data: Buffer.from(text) })
  }

  link(machine: Machine, path: string, target: string, adoptable = false) {
    machine.person((disk) => {
      disk.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true })
      disk.symlinkSync(target, path)
    })
    machine.own.set(path, { target, adoptable })
    if (adoptable) machine.linked.set(path, target)
  }

  /** The person adds a skill of their own: a folder, a checkout, or a link to one. */
  ownSkill(machine: Machine) {
    const name = this.chance(0.6) ? this.pick(NAMES) : `mine-${++this.serial}`
    const path = `${this.pick(machine.folders)}/${name}`
    if (machine.disk.peek(path)) return
    // Everyplace took their link here and then the skill left the profile.
    machine.own.delete(path)
    const text = `---\nname: ${name}\n---\n[[person:${++this.serial}]]\n`
    const kind = this.random()
    if (kind < 0.4) {
      const from = `${machine.home}/${this.chance(0.7) ? "other-manager" : "projects"}/${name}`
      if (!machine.owns(from)) this.put(machine, `${from}/SKILL.md`, text)
      this.link(machine, path, from, machine.adopts && from.includes("/other-manager/"))
      return `links ${path}`
    }
    this.put(machine, `${path}/SKILL.md`, text)
    if (kind < 0.7) this.put(machine, `${path}/.git/HEAD`, `ref: refs/heads/main [[person:${++this.serial}]]\n`)
    return `adds ${path}`
  }

  edit(machine: Machine, read?: Set<string>) {
    const done = this.change(machine, read)
    if (!done) return
    // A person's change can invalidate the snapshot taken by a concurrent sync.
    machine.newest = undefined
    this.add("edit")
    this.note(`person at ${machine.name} ${done}`)
  }

  /** One change by the person. A path in `read` is one the running command already looked at. */
  change(machine: Machine, read?: Set<string>): string | undefined {
    const { disk, own, store, home } = machine
    const what = this.random()
    const managed = () => {
      const files = [...disk.walk(store)].filter(([path, node]) => node.kind === "file" && /^\/(skills|instructions|scripts)\//.test(path.slice(store.length)) && !/\/\.everyplace-/.test(path) && (!read || read.has(path))).map(([path]) => path)
      return files.length ? this.pick(files) : undefined
    }
    if (what < 0.15) return this.ownSkill(machine)
    if (what < 0.3) {
      const path = managed()
      if (!path) return
      this.put(machine, path, `changed here [[person:${++this.serial}]]\n`, { store: true })
      return `changes ${path}`
    }
    if (what < 0.37) {
      const path = managed()
      if (!path?.includes("/skills/")) return
      const added = `${path.slice(0, path.lastIndexOf("/"))}/mine-${++this.serial}.md`
      this.put(machine, added, `added here [[person:${this.serial}]]\n`, { store: true })
      return `adds ${added}`
    }
    if (what < 0.6) {
      // They clean up something of theirs, which is also how they end a conflict.
      const candidates = [...own.keys()].filter(path => (!read || read.has(path)) && (path.startsWith(`${store}/`) || machine.folders.some(folder => path.startsWith(`${folder}/`))))
      const path = candidates.length ? this.pick(candidates) : undefined
      if (!path) return
      const folder = machine.folders.find(folder => path.startsWith(`${folder}/`))
      const whole = own.get(path)!.folder ?? (folder ? `${folder}/${path.slice(folder.length + 1).split("/")[0]}` : path)
      if (own.get(whole)?.adoptable && machine.token) return
      machine.person(disk => disk.rmSync(whole, { recursive: true }))
      machine.gone.add(whole)
      for (const other of own.keys()) if (other === whole || other.startsWith(`${whole}/`)) own.delete(other)
      return `removes ${whole}`
    }
    if (what < 0.68) {
      const links = machine.folders.flatMap(folder => [...disk.walk(folder)].filter(([path, node]) => node.kind === "link" && node.target.startsWith(`${store}/`) && !own.has(path) && (!read || read.has(path))).map(([path]) => path))
      if (!links.length) return
      const path = this.pick(links)
      machine.person(disk => disk.rmSync(path))
      machine.gone.add(path)
      if (this.chance(0.4)) return `removes the link ${path}`
      const text = `---\nname: mine\n---\n[[person:${++this.serial}]]\n`
      if (this.chance(0.5)) this.put(machine, `${path}/SKILL.md`, text)
      else {
        const from = `${home}/projects/skill-${this.serial}`
        this.put(machine, `${from}/SKILL.md`, text)
        this.link(machine, path, from)
      }
      return `puts their own at ${path}`
    }
    if (!machine.texts.size) return
    const [path, text] = this.pick([...machine.texts])
    if ((read && !read.has(path)) || !disk.peek(path.slice(0, path.lastIndexOf("/")))) return
    const current = disk.peek(path)?.data.toString("latin1") ?? ""
    const block = current.match(BLOCK)?.[0]
    const line = `line [[person:${++this.serial}]]\n`
    let next: string
    if (block && what < 0.72) {
      next = current.replace(block, "")
      text.removed = true
      text.edited = undefined
    } else if (block && what < 0.76) {
      text.edited = block.replace("\n<!-- everyplace:end", `\n${line}<!-- everyplace:end`)
      next = current.replace(block, () => text.edited!)
    } else if (what < 0.88) {
      next = current + (current && !current.endsWith("\n") ? "\n" : "") + line
      text.text += `\n${line}`
    } else {
      next = line + current
      text.text = line + text.text
    }
    machine.person(disk => disk.writeFileSync(path, Buffer.from(next, "latin1")))
    text.exists = true
    text.touched = true
    return `edits ${text.edited ? "the block in " : text.removed ? "out the block of " : ""}${path}`
  }

  // The promises

  /** Whether `data` is somewhere in Everyplace's own folder, which is where it keeps copies. */
  copied(machine: Machine, data: Buffer) {
    for (const [, node] of machine.disk.walk(machine.data)) if (node.kind === "file" && node.data.equals(data)) return true
    return false
  }

  checkPerson(machine: Machine) {
    const { disk, own } = machine
    const lost = (path: string, how: string) => new Broken(1, `${machine.name}${machine.old ? " (previous CLI)" : ""} ${how} ${path}, which the person made`)
    for (const [path, { data, target, adoptable, store }] of own) {
      const node = disk.peek(path)
      if (data) {
        if (node?.kind === "file" && node.data.equals(data)) continue
        if (!this.copied(machine, data)) throw lost(path, node ? "overwrote" : "deleted")
        // Everyplace moved the store aside, with the change in it.
        own.delete(path)
      } else if (node?.kind !== "link" || node.target !== target) {
        const adopted = disk.peek(`${machine.data}/adopted-links.json`)?.data.toString() ?? "{}"
        if (store && [...disk.walk(machine.data)].some(([, node]) => node.kind === "link" && node.target === target)) own.delete(path)
        else if (!adoptable || JSON.parse(adopted)[path] !== target) throw lost(path, node ? `(${target}, noted: ${adopted}) put ${node.target ?? node.kind} at` : "deleted")
      }
    }
    for (const [path, { text, exists, edited }] of machine.texts) {
      const node = disk.peek(path)
      const current = node?.kind === "file" ? node.data.toString("latin1") : ""
      if (exists && !node && loose(text)) throw lost(path, "deleted")
      const outside = current.replace(BLOCK, "")
      if (loose(outside) !== loose(text)) throw lost(path, `${JSON.stringify(loose(outside).slice(0, 200))} is not ${JSON.stringify(loose(text).slice(0, 200))}: changed the text around its block in`)
      if (edited && !current.includes(edited)) throw lost(path, "changed the edited block in")
    }
  }

  /** After `unpair`: outside of Everyplace's own folder there is what the person made and nothing else. */
  checkClean(machine: Machine) {
    const { disk, own, home, data } = machine
    this.add("unpaired")
    for (const [path, node] of disk.walk(home)) {
      if (path === data || path.startsWith(`${data}/`) || node.kind === "dir") continue
      if (own.has(path)) {
        const { data, target } = own.get(path)!
        if (data ? !node.data.equals(data) : node.target !== target) throw new Broken(5, `unpair left ${path} changed on ${machine.name}`)
        continue
      }
      if (node.target && node.target === machine.linked.get(path)) {
        own.set(path, { target: node.target, adoptable: true })
        continue
      }
      const text = machine.texts.get(path)
      if (!text) throw new Broken(5, `unpair left ${path} on ${machine.name}`)
      const current = node.data.toString("latin1")
      if (text.edited || text.touched) {
        if (!text.edited && BLOCK.test(current)) throw new Broken(5, `unpair left its block in ${path} on ${machine.name}`)
        continue
      }
      if (!text.exists || current !== text.text) throw new Broken(5, `unpair left ${path} changed on ${machine.name}: ${JSON.stringify(current)} was ${text.exists ? JSON.stringify(text.text) : "not there"}`)
    }
    for (const [path, { store }] of own) if (!store && !disk.peek(path)) throw new Broken(5, `unpair left ${machine.name} without ${path}`)
    for (const [path, text] of machine.texts) {
      if (text.exists && !disk.peek(path) && !text.touched) throw new Broken(5, `unpair left ${machine.name} without ${path}`)
      const now = disk.peek(path)
      machine.texts.set(path, { text: text.edited ? now!.data.toString("latin1").replace(BLOCK, "") : now?.data.toString("latin1") ?? "", exists: Boolean(now), touched: false, edited: text.edited })
    }
    if (disk.peek(machine.store)) throw new Broken(5, `unpair left the files of the profile in use on ${machine.name}`)
  }

  /** Lets every computer that can connect catch up, and then checks that they all did. */
  async settle() {
    this.add("quiet check")
    await this.quietly(() => this.catchUp())
    // Somebody presses "Sync now", which also puts back what a person deleted.
    for (const space of this.spaces) await requestSync(this.db, space.userId, space.id)
    for (const machine of this.machines) if (machine.token) machine.gone.clear()
    await this.quietly(() => this.catchUp())
  }

  /** Runs `work` while no new fault starts. */
  async quietly(work: () => Promise<void>) {
    this.calm = true
    await work()
    this.calm = false
  }

  async catchUp(machines = this.machines) {
    for (const machine of machines) {
      if (this.now < machine.offlineUntil || !machine.token || this.tokens.get(machine.token)!.removed) continue
      machine.full = false
      const { space, machineId } = this.tokens.get(machine.token)!
      const state = () => this.sqlite.prepare("SELECT m.revision AS applied, w.revision FROM machines m JOIN workspaces w ON w.id = m.workspace_id WHERE m.id = ?").get(machineId) as { applied: number, revision: number }
      const said: string[] = []
      for (let i = 0; i < 4 && (!i || state().applied !== state().revision); i++) {
        this.now += 6 * 60_000
        machine.watcher ??= new Process(machine, machine.old ? this.options.previous! : this.options.cli, ["sync", "--watch", ...this.adopting(machine)])
        const lines: string[] = machine.log = []
        await this.go(machine, machine.watcher)
        said.push(...lines)
        if (machine.watcher.state === "waiting") continue
        machine.watcher = undefined
        if (lines.at(-1) !== "Pairing changed. Sync stopped.") throw new Broken(2, `${machine.name} is paired and its watcher stopped: ${lines.slice(-3).join(" | ")}`)
      }
      const { applied, revision } = state()
      const reason = this.disagreement(machine, space)
      if (applied !== revision && !reason) throw new Broken(2, `${machine.name} stays at ${applied} of ${revision} and nothing of the person is in the way${machine.old ? " (previous CLI)" : ""}: ${said.slice(-6).join(" | ")}`)
      if (applied !== revision) this.add("person in the way")
      this.checkInstalled(machine, space)
    }
  }

  /** What the person has where the profile wants something else. That is a conflict by design. */
  disagreement(machine: Machine, space: Space) {
    for (const [path, { store }] of machine.own) {
      if (store) return path
      const folder = machine.folders.find(folder => path.startsWith(`${folder}/`))
      const name = folder && path.slice(folder.length + 1).split("/")[0]
      if (name && [...space.items.values()].some(item => item.kind === "skill" && item.name === name)) return path
    }
  }

  checkInstalled(machine: Machine, space: Space) {
    const { disk, store } = machine
    const { machineId, skillsOnly } = this.tokens.get(machine.token!)!
    const wrong = (what: string) => new Broken(2, `${machine.name} says it is up to date but ${what}`)
    const off = new Set((this.sqlite.prepare("SELECT item_id, agent, enabled FROM skill_exclusions WHERE machine_id = ?").all(machineId) as { item_id: string, agent: string, enabled: number | null }[]).filter(row => !row.enabled).map(row => `${row.item_id} ${row.agent}`))
    const isOff = (item: Item, agent: string) => off.has(`${item.id} ${agent}`)
    const expected = new Set<string>()
    const gone = (path: string) => [...machine.gone].some(other => path === other || path.startsWith(`${other}/`))
    const same = (path: string, body: string) => {
      expected.add(path)
      if (machine.own.has(path)) return
      const node = disk.peek(path)
      if (!node && gone(path)) return
      if (node?.kind !== "file" || node.data.toString() !== body) throw wrong(`${path} ${node ? "is not the last version" : "is missing"}`)
    }
    const items = [...space.items.values()].filter(item => !skillsOnly || item.kind === "skill")
    const connections = new Map(items.filter(item => item.kind === "connection" && !(isOff(item, "claude") && isOff(item, "codex"))).map(item => [item.name, item.body]))
    const path = `${store}/connections.json`
    let rows: unknown
    try {
      rows = JSON.parse(disk.peek(path)?.data.toString() ?? "")
    } catch {
      throw wrong(`${path} is missing or invalid`)
    }
    if (!Array.isArray(rows) || rows.length !== connections.size) throw wrong(`${path} has the wrong number of connections`)
    for (const row of rows) {
      if (!connections.has(row?.name) || connections.get(row.name) !== row.url) throw wrong(`${path} has a stale or unexpected connection`)
      connections.delete(row.name)
    }
    for (const item of items) {
      if (item.kind === "script" || item.kind === "instruction") same(`${store}/${item.kind}s/${item.name}`, item.body)
      if (item.kind !== "skill") continue
      const folder = `${store}/skills/${item.name}`
      const agents = { [`${machine.home}/.claude/skills`]: "claude", [`${machine.home}/.agents/skills`]: "codex", [`${machine.home}/.gemini/config/skills`]: "codex" }
      const nobody = isOff(item, "claude") && isOff(item, "codex")
      const mine = machine.owns(folder)
      if (nobody || mine) for (const [path] of disk.walk(folder)) expected.add(path)
      else {
        same(`${folder}/SKILL.md`, item.body)
        for (const [file, text] of Object.entries(item.files ?? {})) same(`${folder}/${file}`, text)
      }
      for (const dir of machine.folders) {
        const path = `${dir}/${item.name}`
        if (mine || machine.owns(path) && !machine.own.get(path)?.adoptable) continue
        const node = disk.peek(path)
        if (machine.own.get(path)?.adoptable && node?.target === machine.own.get(path)!.target) continue
        if (!node && gone(path)) continue
        if (isOff(item, agents[dir]!) ? node && !machine.own.has(path) : node?.target !== folder) throw wrong(`${path} ${node ? "leads to another place" : "is missing"}`)
      }
    }
    for (const [path, node] of disk.walk(store)) {
      if (node.kind === "dir" || !/^\/(skills|instructions|scripts)\//.test(path.slice(store.length)) || expected.has(path) || machine.own.has(path)) continue
      throw wrong(`${path} is not in the profile`)
    }
    for (const dir of machine.folders) {
      for (const [path, node] of disk.walk(dir)) {
        if (node.kind !== "link" || machine.own.has(path) || disk.peek(path, true)) continue
        throw wrong(`${path} leads nowhere`)
      }
    }
    for (const [path, node] of disk.walk(machine.home)) {
      if (/\/\.everyplace-(?!manifest\.json|sidecars)/.test(path) && (path.startsWith(`${store}/skills/`) || !path.startsWith(`${machine.data}/`))) throw wrong(`it left ${path} behind`)
      // A block the person changed is theirs, and stays after `unpair` too.
      if (node.kind !== "file" || /\/everyplace\/(backup|private)/.test(path) || machine.texts.get(path)?.edited) continue
      for (const id of texts(node.data.toString("latin1"))) if (id !== space.id) throw new Broken(4, `${machine.name} is in ${space.userId}/${space.name} and has a text of another profile in ${path}`)
    }
    const agents = { ".claude/CLAUDE.md": "claude", ".codex/AGENTS.md": "codex", ".gemini/GEMINI.md": "gemini" }
    for (const [file, agent] of Object.entries(agents)) {
      const text = machine.texts.get(`${machine.home}/${file}`)
      if (!text || text.removed || text.edited) continue
      const bodies = items.filter(item => item.kind === "instruction" && !isOff(item, agent)).sort((a, b) => a.name < b.name ? -1 : 1).map(item => item.body)
      const block = disk.peek(`${machine.home}/${file}`)?.data.toString().match(BLOCK)?.[0]
      const installed = block?.split("\n").slice(1, -2).join("\n") ?? ""
      if (disk.peek(`${machine.home}/${file.split("/")[0]}`) && installed !== bodies.join("\n\n").trim()) throw wrong(`${file} has other instructions than the profile`)
    }
  }
}
