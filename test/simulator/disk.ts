import { constants } from "node:fs"
import { resolve } from "node:path"

/**
 * One computer's disk, in memory. It implements the synchronous `node:fs` calls the CLI and its dependencies make,
 * with the errors and link rules of a real one; `test/sync-simulator.test.ts` compares it with the disk of this
 * computer. Every call goes through `step`, so a world can cut the power, fill the disk or let somebody edit a file
 * between any two of them.
 */
export type Node = {
  ino: number
  kind: "file" | "dir" | "link"
  mode: number
  mtime: bigint
  ctime: bigint
  nlink: number
  data: Buffer
  entries: Map<string, Node>
  target: string
}

export type Step = { call: string, path: string, writes: boolean, bytes?: number }

/** Thrown by `step` to write only the first `keep` bytes and then fail with `error`. */
export class TornWrite extends Error {
  keep: number
  error: Error
  constructor(keep: number, error: Error) {
    super("torn write")
    this.keep = keep
    this.error = error
  }
}

const ERRNO: Record<string, [number, string]> = {
  ENOENT: [-2, "no such file or directory"], EBADF: [-9, "bad file descriptor"], EACCES: [-13, "permission denied"],
  EEXIST: [-17, "file already exists"], ENOTDIR: [-20, "not a directory"], EISDIR: [-21, "illegal operation on a directory"],
  EINVAL: [-22, "invalid argument"], ENOSPC: [-28, "no space left on device"], ENOTEMPTY: [-39, "directory not empty"],
  ELOOP: [-40, "too many symbolic links encountered"], EPERM: [-1, "operation not permitted"],
}

export function diskError(code: string, syscall: string, path?: string, dest?: string) {
  const [errno, text] = ERRNO[code]!
  const where = path === undefined ? "" : ` '${path}'${dest === undefined ? "" : ` -> '${dest}'`}`
  return Object.assign(new Error(`${code}: ${text}, ${syscall}${where}`), { errno, code, syscall, path, dest })
}

const TYPE = { file: constants.S_IFREG, dir: constants.S_IFDIR, link: constants.S_IFLNK }
const NONE = new Map<string, Node>()
const EMPTY = Buffer.alloc(0)

class Stats {
  dev: number | bigint
  ino: number | bigint
  mode: number | bigint
  nlink: number | bigint
  uid: number | bigint
  gid: number | bigint
  size: number | bigint
  mtimeMs: number | bigint
  ctimeMs: number | bigint
  mtimeNs?: bigint
  ctimeNs?: bigint
  #kind: Node["kind"]
  constructor(node: Node, dev: number, big: boolean) {
    const as = big ? BigInt : Number
    this.#kind = node.kind
    this.dev = as(dev)
    this.ino = as(node.ino)
    this.mode = as(TYPE[node.kind] | node.mode)
    this.nlink = as(node.nlink)
    this.uid = as(1000)
    this.gid = as(1000)
    this.size = as(node.kind === "file" ? node.data.length : node.kind === "link" ? Buffer.byteLength(node.target) : node.entries.size)
    this.mtimeMs = big ? node.mtime / 1_000_000n : Number(node.mtime) / 1e6
    this.ctimeMs = big ? node.ctime / 1_000_000n : Number(node.ctime) / 1e6
    if (big) {
      this.mtimeNs = node.mtime
      this.ctimeNs = node.ctime
    }
  }

  get mtime() { return new Date(Number(this.mtimeMs)) }
  get ctime() { return new Date(Number(this.ctimeMs)) }
  isFile() { return this.#kind === "file" }
  isDirectory() { return this.#kind === "dir" }
  isSymbolicLink() { return this.#kind === "link" }
  isFIFO() { return false }
  isSocket() { return false }
  isBlockDevice() { return false }
  isCharacterDevice() { return false }
}

class Dirent {
  name: string
  parentPath: string
  #kind: Node["kind"]
  constructor(name: string, parentPath: string, kind: Node["kind"]) {
    this.name = name
    this.parentPath = parentPath
    this.#kind = kind
  }

  get path() { return this.parentPath }
  isFile() { return this.#kind === "file" }
  isDirectory() { return this.#kind === "dir" }
  isSymbolicLink() { return this.#kind === "link" }
}

type Options = string | null | undefined | { encoding?: string | null, flag?: string | number, mode?: number, recursive?: boolean, force?: boolean, bigint?: boolean, throwIfNoEntry?: boolean, withFileTypes?: boolean }
const option = (options: Options | number) => typeof options === "object" && options ? options : { encoding: options as string | undefined }

function openFlags(flags: string | number = "r") {
  if (typeof flags === "number") return flags
  const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_EXCL } = constants
  const known: Record<string, number> = {
    "r": O_RDONLY, "r+": O_RDWR, "w": O_WRONLY | O_CREAT | O_TRUNC, "wx": O_WRONLY | O_CREAT | O_EXCL,
    "w+": O_RDWR | O_CREAT | O_TRUNC, "wx+": O_RDWR | O_CREAT | O_EXCL, "a": O_WRONLY | O_CREAT | O_APPEND, "ax": O_WRONLY | O_CREAT | O_APPEND | O_EXCL, "a+": O_RDWR | O_CREAT | O_APPEND,
  }
  if (known[flags] === undefined) throw new Error(`The simulated disk does not know the flags ${flags}.`)
  return known[flags]
}

export class Disk {
  /** Called before every call. It may change the disk, or throw to make the call fail. */
  step: (step: Step) => void = () => {}
  /** The wall clock of this computer in nanoseconds. */
  now: () => bigint
  /** The device number the running process sees. Each process gets its own, so nothing a process kept in memory outlives it. */
  dev: () => number = () => 1
  root: Node
  #ino = 1
  #fds = new Map<number, { node: Node, flags: number, at: number }>()
  #fd = 100

  constructor(now: () => bigint) {
    this.now = now
    this.root = this.#make("dir", 0o755)
  }

  #make(kind: Node["kind"], mode: number): Node {
    const now = this.now()
    return { ino: ++this.#ino, kind, mode: mode & 0o7777, mtime: now, ctime: now, nlink: kind === "dir" ? 2 : 1, data: EMPTY, entries: kind === "dir" ? new Map() : NONE, target: "" }
  }

  #touch(node: Node, content = true) {
    const now = this.now()
    if (content) node.mtime = now
    node.ctime = now
  }

  /** Follows `path`. With `last` false a link at its end is returned as it is. */
  #find(path: string, call: string, last = true, dest?: string): { parent: Node, name: string, node: Node | undefined, real: string } {
    let parts = path.split("/")
    const stack: { node: Node, name: string }[] = [{ node: this.root, name: "" }]
    let links = 0
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (part === "" || part === ".") continue
      const here = stack.at(-1)!.node
      if (here.kind !== "dir") throw diskError("ENOTDIR", call, path, dest)
      if (part === "..") {
        if (stack.length > 1) stack.pop()
        continue
      }
      if (!(here.mode & 0o100)) throw diskError("EACCES", call, path, dest)
      const node = here.entries.get(part)
      let end = true
      for (let j = i + 1; j < parts.length; j++) if (parts[j] !== "" && parts[j] !== ".") { end = false; break }
      if (!node) {
        if (!end) throw diskError("ENOENT", call, path, dest)
        return { parent: here, name: part, node: undefined, real: this.#real(stack, part) }
      }
      if (node.kind === "link" && (!end || last)) {
        if (++links > 40) throw diskError("ELOOP", call, path, dest)
        parts = [...node.target.split("/"), ...parts.slice(i + 1)]
        if (node.target.startsWith("/")) stack.length = 1
        i = -1
        continue
      }
      if (end) return { parent: here, name: part, node, real: this.#real(stack, part) }
      stack.push({ node, name: part })
    }
    const at = stack.at(-1)!
    return { parent: stack.at(-2)?.node ?? this.root, name: at.name, node: at.node, real: this.#real(stack) }
  }

  #real = (stack: { name: string }[], leaf?: string) => (leaf === undefined ? stack : [...stack, { name: leaf }]).map(entry => entry.name).join("/") || "/"

  #writable(dir: Node, call: string, path: string, dest?: string) {
    if (!(dir.mode & 0o200)) throw diskError("EACCES", call, path, dest)
  }

  #put(parent: Node, name: string, node: Node) {
    parent.entries.set(name, node)
    if (node.kind === "dir") parent.nlink++
    this.#touch(parent)
  }

  #drop(parent: Node, name: string) {
    const node = parent.entries.get(name)!
    parent.entries.delete(name)
    if (node.kind === "dir") parent.nlink--
    node.nlink--
    this.#touch(node, false)
    this.#touch(parent)
  }

  /** Runs `write` for the first `keep` bytes and fails when the world cuts this write short. */
  #torn(step: Step, write: (keep: number) => void) {
    try {
      this.step(step)
    } catch (error) {
      if (!(error instanceof TornWrite)) throw error
      write(error.keep)
      throw error.error
    }
    write(Infinity)
  }

  statSync = (path: string, options?: Options) => this.#stat("stat", path, option(options), true)
  lstatSync = (path: string, options?: Options) => this.#stat("lstat", path, option(options), false)

  #stat(call: string, path: string, { bigint = false, throwIfNoEntry = true }: Exclude<Options, string | null | undefined>, follow: boolean) {
    this.step({ call, path, writes: false })
    let node: Node | undefined
    try {
      node = this.#find(path, call, follow).node
    } catch (error: any) {
      if (!throwIfNoEntry && (error.code === "ENOENT" || (follow && error.code === "ENOTDIR"))) return undefined
      throw error
    }
    if (!node) {
      if (!throwIfNoEntry) return undefined
      throw diskError("ENOENT", call, path)
    }
    return new Stats(node, this.dev(), bigint)
  }

  fstatSync = (fd: number, options?: Options) => new Stats(this.#open(fd, "fstat").node, this.dev(), option(options).bigint ?? false)

  existsSync = (path: string) => {
    this.step({ call: "access", path, writes: false })
    try {
      return this.#find(path, "access").node !== undefined
    } catch {
      return false
    }
  }

  accessSync = (path: string, mode = 0) => {
    this.step({ call: "access", path, writes: false })
    const { node } = this.#find(path, "access")
    if (!node) throw diskError("ENOENT", "access", path)
    if (((node.mode >> 6) & mode) !== mode) throw diskError("EACCES", "access", path)
  }

  statfsSync = (path: string) => {
    if (!this.existsSync(path)) throw diskError("ENOENT", "statfs", path)
    return { type: 1, bsize: 4096, blocks: 1 << 24, bfree: 1 << 22, bavail: 1 << 22, files: 1 << 20, ffree: 1 << 19 }
  }

  realpathSync = (path: string) => {
    this.step({ call: "lstat", path, writes: false })
    const { node, real } = this.#find(resolve(path), "lstat")
    if (!node) throw diskError("ENOENT", "lstat", path)
    return real
  }

  readlinkSync = (path: string) => {
    this.step({ call: "readlink", path, writes: false })
    const { node } = this.#find(path, "readlink", false)
    if (!node) throw diskError("ENOENT", "readlink", path)
    if (node.kind !== "link") throw diskError("EINVAL", "readlink", path)
    return node.target
  }

  readdirSync = (path: string, options?: Options): any[] => {
    const { withFileTypes } = option(options)
    this.step({ call: "scandir", path, writes: false })
    const { node } = this.#find(path, "scandir")
    if (!node) throw diskError("ENOENT", "scandir", path)
    if (node.kind !== "dir") throw diskError("ENOTDIR", "scandir", path)
    if (!(node.mode & 0o400)) throw diskError("EACCES", "scandir", path)
    const names = [...node.entries.keys()].sort()
    return names.map(name => withFileTypes ? new Dirent(name, path, node.entries.get(name)!.kind) : name)
  }

  #open(fd: number, call: string) {
    const open = this.#fds.get(fd)
    if (!open) throw diskError("EBADF", call)
    return open
  }

  #openNode(path: string, flags: number, mode: number) {
    const { O_ACCMODE = 3, O_CREAT, O_EXCL, O_TRUNC, O_NOFOLLOW, O_DIRECTORY } = constants as typeof constants & { O_ACCMODE?: number }
    const found = this.#find(path, "open", !(flags & O_EXCL && flags & O_CREAT) && !(flags & O_NOFOLLOW))
    let node = found.node
    const writes = (flags & O_ACCMODE) !== 0
    if (node && flags & O_CREAT && flags & O_EXCL) throw diskError("EEXIST", "open", path)
    if (node?.kind === "link") throw diskError("ELOOP", "open", path)
    if (node?.kind === "dir" && writes) throw diskError("EISDIR", "open", path)
    if (node && node.kind !== "dir" && flags & O_DIRECTORY) throw diskError("ENOTDIR", "open", path)
    if (!node) {
      if (!(flags & O_CREAT)) throw diskError("ENOENT", "open", path)
      this.#writable(found.parent, "open", path)
      node = this.#make("file", mode & ~0o022)
      this.#put(found.parent, found.name, node)
    } else {
      if ((writes && !(node.mode & 0o200)) || ((flags & O_ACCMODE) !== constants.O_WRONLY && !(node.mode & 0o400))) throw diskError("EACCES", "open", path)
      if (flags & O_TRUNC) {
        node.data = EMPTY
        this.#touch(node)
      }
    }
    return node
  }

  openSync = (path: string, flags?: string | number, mode = 0o666) => {
    const bits = openFlags(flags)
    this.step({ call: "open", path, writes: (bits & (constants.O_CREAT | constants.O_TRUNC)) !== 0 })
    const node = this.#openNode(path, bits, mode)
    this.#fds.set(++this.#fd, { node, flags: bits, at: 0 })
    return this.#fd
  }

  closeSync = (fd: number) => {
    this.#open(fd, "close")
    this.#fds.delete(fd)
  }

  fsyncSync = (fd: number) => { this.#open(fd, "fsync") }

  readFileSync = (path: string | number, options?: Options): any => {
    const { encoding, flag } = option(options)
    let node: Node
    if (typeof path === "number") node = this.#open(path, "read").node
    else {
      this.step({ call: "open", path, writes: false })
      node = this.#openNode(path, openFlags(flag), 0o666)
    }
    if (node.kind === "dir") throw diskError("EISDIR", "read")
    return encoding ? node.data.toString(encoding as BufferEncoding) : Buffer.from(node.data)
  }

  #write(node: Node, bytes: Buffer, at: number, keep: number) {
    const part = bytes.subarray(0, Math.min(keep, bytes.length))
    const next = Buffer.alloc(Math.max(node.data.length, at + part.length))
    node.data.copy(next)
    part.copy(next, at)
    node.data = next
    this.#touch(node)
  }

  writeFileSync = (path: string | number, data: string | Uint8Array, options?: Options) => {
    const { encoding, flag, mode = 0o666 } = option(options)
    const bytes = typeof data === "string" ? Buffer.from(data, (encoding ?? "utf8") as BufferEncoding) : Buffer.from(data)
    if (typeof path === "number") {
      const open = this.#open(path, "write")
      this.#torn({ call: "write", path: "", writes: true, bytes: bytes.length }, (keep) => {
        this.#write(open.node, bytes, open.at, keep)
        open.at += Math.min(keep, bytes.length)
      })
      return
    }
    const flags = openFlags(flag ?? "w")
    this.step({ call: "open", path, writes: true })
    const node = this.#openNode(path, flags, mode)
    this.#torn({ call: "write", path, writes: true, bytes: bytes.length }, keep => this.#write(node, bytes, flags & constants.O_APPEND ? node.data.length : 0, keep))
  }

  appendFileSync = (path: string, data: string | Uint8Array, options?: Options) => this.writeFileSync(path, data, { ...option(options), flag: "a" })

  copyFileSync = (from: string, to: string, mode = 0) => {
    this.step({ call: "copyfile", path: from, writes: true })
    const { node } = this.#find(from, "copyfile", true, to)
    if (!node) throw diskError("ENOENT", "copyfile", from, to)
    if (node.kind === "dir") throw diskError("EISDIR", "copyfile", from, to)
    this.writeFileSync(to, node.data, { flag: mode & constants.COPYFILE_EXCL ? "wx" : "w", mode: node.mode })
    const copy = this.#find(to, "copyfile").node!
    copy.mode = node.mode
  }

  mkdirSync = (path: string, options?: Options | number) => {
    const { recursive, mode = 0o777 } = typeof options === "number" ? { mode: options } as { recursive?: boolean, mode: number } : option(options)
    if (!recursive) {
      this.step({ call: "mkdir", path, writes: true })
      const { parent, name, node } = this.#find(path, "mkdir", false)
      if (node) throw diskError("EEXIST", "mkdir", path)
      this.#writable(parent, "mkdir", path)
      this.#put(parent, name, this.#make("dir", mode & ~0o022))
      return undefined
    }
    let first: string | undefined
    let at = ""
    for (const part of path.split("/")) {
      if (!part) continue
      at += "/" + part
      let node: Node | undefined
      try {
        node = this.#find(at, "mkdir").node
      } catch (error: any) {
        if (error.code === "ENOTDIR") throw diskError("ENOTDIR", "mkdir", path)
        throw error
      }
      if (node?.kind === "dir") continue
      if (node) throw diskError(at === path ? "EEXIST" : "ENOTDIR", "mkdir", path)
      this.step({ call: "mkdir", path: at, writes: true })
      const found = this.#find(at, "mkdir", false)
      if (found.node) throw diskError(found.node.kind === "link" ? "ENOENT" : "EEXIST", "mkdir", path)
      this.#writable(found.parent, "mkdir", path)
      this.#put(found.parent, found.name, this.#make("dir", mode & ~0o022))
      first ??= at
    }
    return first
  }

  mkdtempSync = (prefix: string) => {
    for (let i = 0; ; i++) {
      const path = `${prefix}${String(this.#ino + i).padStart(6, "0")}`
      if (this.existsSync(path)) continue
      this.mkdirSync(path, { mode: 0o700 })
      return path
    }
  }

  symlinkSync = (target: string, path: string) => {
    this.step({ call: "symlink", path, writes: true })
    const { parent, name, node } = this.#find(path, "symlink", false)
    if (node) throw diskError("EEXIST", "symlink", target, path)
    this.#writable(parent, "symlink", target, path)
    const link = this.#make("link", 0o777)
    link.target = target
    this.#put(parent, name, link)
  }

  linkSync = (from: string, to: string) => {
    this.step({ call: "link", path: to, writes: true })
    const { node } = this.#find(from, "link", false, to)
    if (!node) throw diskError("ENOENT", "link", from, to)
    const target = this.#find(to, "link", false)
    if (target.node) throw diskError("EEXIST", "link", from, to)
    if (node.kind === "dir") throw diskError("EPERM", "link", from, to)
    this.#writable(target.parent, "link", from, to)
    target.parent.entries.set(target.name, node)
    node.nlink++
    this.#touch(node, false)
    this.#touch(target.parent)
  }

  renameSync = (from: string, to: string) => {
    this.step({ call: "rename", path: to, writes: true })
    const source = this.#find(from, "rename", false, to)
    const target = this.#find(to, "rename", false, to)
    if (!source.node) throw diskError("ENOENT", "rename", from, to)
    this.#writable(source.parent, "rename", from, to)
    this.#writable(target.parent, "rename", from, to)
    if (target.node === source.node) return
    if (`${source.real}/`.startsWith(`${target.real}/`)) throw diskError("ENOTEMPTY", "rename", from, to)
    if (source.node.kind === "dir") {
      if (`${target.real}/`.startsWith(`${source.real}/`)) throw diskError("EINVAL", "rename", from, to)
      if (target.node && target.node.kind !== "dir") throw diskError("ENOTDIR", "rename", from, to)
      if (target.node?.entries.size) throw diskError("ENOTEMPTY", "rename", from, to)
    } else if (target.node?.kind === "dir") throw diskError("EISDIR", "rename", from, to)
    const node = source.node
    if (target.node) this.#drop(target.parent, target.name)
    source.parent.entries.delete(source.name)
    if (node.kind === "dir") source.parent.nlink--
    this.#touch(source.parent)
    this.#put(target.parent, target.name, node)
    this.#touch(node, false)
  }

  unlinkSync = (path: string) => {
    this.step({ call: "unlink", path, writes: true })
    const { parent, name, node } = this.#find(path, "unlink", false)
    if (!node) throw diskError("ENOENT", "unlink", path)
    if (node.kind === "dir") throw diskError("EISDIR", "unlink", path)
    this.#writable(parent, "unlink", path)
    this.#drop(parent, name)
  }

  rmdirSync = (path: string) => {
    this.step({ call: "rmdir", path, writes: true })
    const { parent, name, node } = this.#find(path, "rmdir", false)
    if (!node) throw diskError("ENOENT", "rmdir", path)
    if (node.kind !== "dir") throw diskError("ENOTDIR", "rmdir", path)
    if (node.entries.size) throw diskError("ENOTEMPTY", "rmdir", path)
    this.#writable(parent, "rmdir", path)
    this.#drop(parent, name)
  }

  rmSync = (path: string, options?: Options) => {
    const { force, recursive } = option(options)
    this.step({ call: "lstat", path, writes: false })
    let node: Node | undefined
    try {
      node = this.#find(path, "lstat", false).node
    } catch (error: any) {
      if (!force || (error.code !== "ENOENT" && !(recursive && error.code === "ENOTDIR"))) throw error
    }
    if (!node) {
      if (force) return
      throw diskError("ENOENT", "lstat", path)
    }
    if (node.kind !== "dir") return this.unlinkSync(path)
    if (!recursive) throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`), { code: "ERR_FS_EISDIR" })
    for (const name of [...node.entries.keys()].sort()) this.rmSync(`${path}/${name}`, options)
    this.rmdirSync(path)
  }

  chmodSync = (path: string, mode: number) => {
    this.step({ call: "chmod", path, writes: true })
    const { node } = this.#find(path, "chmod")
    if (!node) throw diskError("ENOENT", "chmod", path)
    node.mode = mode & 0o7777
    this.#touch(node, false)
  }

  fchmodSync = (fd: number, mode: number) => {
    this.step({ call: "fchmod", path: "", writes: true })
    const { node } = this.#open(fd, "fchmod")
    node.mode = mode & 0o7777
    this.#touch(node, false)
  }

  /** Closes what a process that died had open. */
  closeAll() {
    this.#fds.clear()
  }

  /** Every path below `at` with its node, without following links and without a `step`. */
  * walk(at = "/"): Generator<[string, Node]> {
    const node = this.peek(at)
    if (node?.kind !== "dir") return
    for (const name of [...node.entries.keys()].sort()) {
      const path = at === "/" ? `/${name}` : `${at}/${name}`
      const child = node.entries.get(name)!
      yield [path, child]
      if (child.kind === "dir") yield * this.walk(path)
    }
  }

  /** The node at `path`, without a `step`. */
  peek(path: string, follow = false) {
    try {
      return this.#find(path, "lstat", follow).node
    } catch {
      return undefined
    }
  }
}
