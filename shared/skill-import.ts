// Reads skills out of downloaded archives and index files. Runs unchanged in the Worker (npm and GitHub
// imports) and in the browser (skill indexes). Downloads and gzip output stop at their byte limits
// while streaming tar entries directly without buffering the unpacked archive.
import { skillFields } from "./skill-fields.ts"

export interface ImportedSkill {
  name: string
  body: string
  source: string
}

export const LIMITS = {
  download: 16 * 1024 ** 2,
  unpacked: 48 * 1024 ** 2,
  skillFile: 256 * 1024,
  index: 512 * 1024,
  skills: 200,
  depth: 10,
}

export class ImportError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export type Source =
  | { kind: "npm"; name: string; version?: string; path: string }
  | { kind: "github"; owner: string; repo: string; path: string; ref?: string }
  | { kind: "index"; url: string }

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const NPM_VERSION = /^[A-Za-z0-9.+_-]{1,64}$/
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/
const GITHUB_REF = /^[A-Za-z0-9._/-]{1,200}$/
const SEGMENT = /^[A-Za-z0-9._@+-]+$/

function cleanPath(path: string) {
  const parts = path.split("/").filter(Boolean)
  if (parts.some((part) => part === "." || part === ".." || !SEGMENT.test(part))) throw new ImportError("That path has a part Everyplace can't read.")
  return parts.join("/")
}

/** `npm:@scope/name[@version][/path]`, `github:owner/repo[/path][#ref]` or `index:https://…`. */
export function parseSource(input: string): Source {
  const source = input.trim()
  const colon = source.indexOf(":")
  const kind = source.slice(0, colon)
  const rest = source.slice(colon + 1).trim()
  if (kind === "npm") {
    const scoped = rest.startsWith("@")
    const parts = rest.split("/")
    const head = scoped ? parts.slice(0, 2).join("/") : parts[0]!
    const path = cleanPath(parts.slice(scoped ? 2 : 1).join("/"))
    const at = head.lastIndexOf("@")
    const [name, version] = at > 0 ? [head.slice(0, at), head.slice(at + 1)] : [head, undefined]
    if (!NPM_NAME.test(name) || name.length > 214) throw new ImportError("That isn't an npm package name, like npm:@scope/package.")
    if (version !== undefined && !NPM_VERSION.test(version)) throw new ImportError("That npm version or tag isn't valid.")
    return { kind, name, version, path }
  }
  if (kind === "github") {
    const [spec = "", ref, extra] = rest.split("#")
    const [owner = "", rawRepo = "", ...path] = spec.split("/")
    const repo = rawRepo.replace(/\.git$/, "")
    if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === "." || repo === "..")
      throw new ImportError("Write a GitHub repository as github:owner/repo, with an optional /path.")
    if (extra !== undefined || (ref !== undefined && (!GITHUB_REF.test(ref) || ref.split("/").includes("..")))) throw new ImportError("That branch, tag or commit isn't valid.")
    return { kind, owner, repo, path: cleanPath(path.join("/")), ref }
  }
  if (kind === "index") {
    let url: URL
    try {
      url = new URL(rest)
    } catch {
      throw new ImportError("Write a skill index as index:https://example.com.")
    }
    if (url.protocol !== "https:" || url.username || url.password) throw new ImportError("A skill index must be a plain https:// address.")
    return { kind, url: url.toString() }
  }
  throw new ImportError("Start with npm:, github: or index:.")
}

/** The source string to store on a skill; pass the skill's folder as `path` so a refresh reads only it. */
export function formatSource(source: Source, path?: string): string {
  if (source.kind === "index") return `index:${source.url}`
  const full = path ?? source.path
  if (source.kind === "npm") return `npm:${source.name}${source.version ? `@${source.version}` : ""}${full ? `/${full}` : ""}`
  return `github:${source.owner}/${source.repo}${full ? `/${full}` : ""}${source.ref ? `#${source.ref}` : ""}`
}

/** Pipes a stream through a byte-counting TransformStream, failing with 413 once it passes `limit` bytes. */
export function limitStream(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  what: string,
): ReadableStream<Uint8Array> {
  if (!stream) return new ReadableStream<Uint8Array>({ start(controller) { controller.close() } })
  let size = 0
  const maxMb = Math.round(limit / 1024 ** 2) || 1
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > limit) {
        controller.error(new ImportError(`${what} is larger than ${maxMb} MB, which is more than Everyplace imports.`, 413))
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

/** Reads a response body, failing once it passes `limit` bytes instead of buffering the rest. */
export async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number, what: string): Promise<Uint8Array> {
  if (!stream) return new Uint8Array()
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new ImportError(`${what} is larger than ${Math.round(limit / 1024 ** 2) || 1} MB, which is more than Everyplace imports.`, 413)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

const isGzip = (data: Uint8Array) => data.byteLength >= 2 && data[0] === 0x1f && data[1] === 0x8b
const headerDecoder = new TextDecoder()
const EMPTY_BYTES = new Uint8Array(0)
const TAR_BLOCK = 512
const MAX_TAR_METADATA = 1024 * 1024
const GZIP_FEED_CHUNK = 64 * 1024
const CORRUPT_TAR = "That archive isn't a tar file Everyplace can read."

export interface TarFile {
  name: string
  type: "file"
  size: number
  data?: Uint8Array
}

function toArrayBufferView(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (data.buffer instanceof ArrayBuffer) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return new Uint8Array(data)
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < TAR_BLOCK; i++) if (block[i] !== 0) return false
  return true
}

function parseTarOctal(block: Uint8Array, offset: number, length: number, allowEmpty: boolean): number | null {
  const end = offset + length
  let i = offset
  while (i < end && (block[i] === 0x20 || block[i] === 0)) i++
  let value = 0
  let digits = 0
  while (i < end) {
    const b = block[i]!
    if (b === 0 || b === 0x20) break
    if (b < 0x30 || b > 0x37) return null
    value = value * 8 + (b - 0x30)
    digits++
    i++
  }
  while (i < end) {
    const b = block[i]!
    if (b !== 0 && b !== 0x20) return null
    i++
  }
  if (digits === 0) return allowEmpty ? 0 : null
  return Number.isSafeInteger(value) ? value : null
}

function parseTarSize(header: Uint8Array): number | null {
  const first = header[124]!
  if ((first & 0x80) !== 0) {
    if (first === 0xff) return null
    let value = first & 0x7f
    for (let i = 125; i < 136; i++) value = value * 256 + header[i]!
    return Number.isSafeInteger(value) ? value : null
  }
  return parseTarOctal(header, 124, 12, true)
}

function validTarChecksum(header: Uint8Array): boolean {
  const stored = parseTarOctal(header, 148, 8, false)
  if (stored === null) return false
  let unsigned = 256
  for (let i = 0; i < 148; i++) unsigned += header[i]!
  for (let i = 156; i < TAR_BLOCK; i++) unsigned += header[i]!
  if (stored === unsigned) return true
  let signed = 256
  for (let i = 0; i < 148; i++) {
    const b = header[i]!
    signed += b < 128 ? b : b - 256
  }
  for (let i = 156; i < TAR_BLOCK; i++) {
    const b = header[i]!
    signed += b < 128 ? b : b - 256
  }
  return stored === signed
}

function isUstar(header: Uint8Array): boolean {
  return header[257] === 0x75 && header[258] === 0x73 && header[259] === 0x74 && header[260] === 0x61 && header[261] === 0x72
}

function readCString(block: Uint8Array, offset: number, length: number): string {
  const limit = offset + length
  let end = offset
  let ascii = true
  while (end < limit) {
    const b = block[end]!
    if (b === 0) break
    if (b >= 0x80) ascii = false
    end++
  }
  if (end === offset) return ""
  if (!ascii) return headerDecoder.decode(block.subarray(offset, end))
  let out = ""
  for (let i = offset; i < end; i++) out += String.fromCharCode(block[i]!)
  return out
}

interface PaxHeader {
  path?: string
  size?: number
}

function parsePaxRecords(bytes: Uint8Array): PaxHeader {
  const result: PaxHeader = {}
  let pos = 0
  while (pos < bytes.byteLength) {
    let space = pos
    while (space < bytes.byteLength && bytes[space] !== 0x20) space++
    if (space === pos || space >= bytes.byteLength) break
    let len = 0
    for (let i = pos; i < space; i++) {
      const digit = bytes[i]! - 0x30
      if (digit < 0 || digit > 9) return result
      len = len * 10 + digit
    }
    if (len <= space - pos + 1 || pos + len > bytes.byteLength) break
    const recordEnd = pos + len
    const valueEnd = bytes[recordEnd - 1] === 0x0a ? recordEnd - 1 : recordEnd
    let eq = space + 1
    while (eq < valueEnd && bytes[eq] !== 0x3d) eq++
    if (eq < valueEnd) {
      const key = headerDecoder.decode(bytes.subarray(space + 1, eq))
      if (key === "path") {
        result.path = headerDecoder.decode(bytes.subarray(eq + 1, valueEnd))
      } else if (key === "size") {
        const parsed = Number(headerDecoder.decode(bytes.subarray(eq + 1, valueEnd)))
        if (Number.isSafeInteger(parsed) && parsed >= 0) result.size = parsed
      }
    }
    pos = recordEnd
  }
  return result
}

function sanitizeTarPath(path: string): string {
  if (!path) return ""
  const c0 = path.charCodeAt(0)
  if (
    c0 !== 47 &&
    c0 !== 46 &&
    path.charCodeAt(1) !== 58 &&
    !path.includes("\\") &&
    !path.includes("//") &&
    !path.includes("/.")
  ) {
    return path
  }
  let normalized = path.replaceAll("\\", "/")
  if (normalized.length >= 3 && normalized[1] === ":" && normalized[2] === "/" && /^[a-zA-Z]$/.test(normalized[0]!)) {
    normalized = normalized.slice(3)
  }
  let start = 0
  while (start < normalized.length && normalized[start] === "/") start++
  if (start > 0) normalized = normalized.slice(start)
  const hasLeadingDotSlash = normalized.startsWith("./")
  const parts = normalized.split("/")
  const resolved: string[] = []
  for (const part of parts) {
    if (part === "..") resolved.pop()
    else if (part !== "." && part !== "") resolved.push(part)
  }
  let result = resolved.join("/")
  if (hasLeadingDotSlash && !result.startsWith("./")) result = `./${result}`
  if (path.endsWith("/") && !result.endsWith("/")) result += "/"
  return result
}

export type ArchiveInput = Uint8Array | ReadableStream<Uint8Array> | null

function openDecompressedReader(
  compressed: ReadableStream<Uint8Array<ArrayBuffer>>,
  getSourceError?: () => ImportError | undefined,
) {
  const reader = compressed.pipeThrough(new DecompressionStream("gzip")).getReader()
  const maxMb = Math.round(LIMITS.unpacked / 1024 ** 2) || 1
  let totalRead = 0
  let finished = false
  return {
    async next(): Promise<Uint8Array | null> {
      for (;;) {
        let step: ReadableStreamReadResult<Uint8Array<ArrayBuffer>>
        try {
          step = await reader.read()
        } catch (error) {
          finished = true
          const upstream = getSourceError?.()
          if (upstream) throw upstream
          if (error instanceof ImportError) throw error
          throw new ImportError(CORRUPT_TAR, 422)
        }
        if (step.done) {
          finished = true
          return null
        }
        if (step.value.byteLength === 0) continue
        totalRead += step.value.byteLength
        if (totalRead > LIMITS.unpacked) {
          finished = true
          await reader.cancel().catch(() => {})
          throw new ImportError(`The unpacked archive is larger than ${maxMb} MB, which is more than Everyplace imports.`, 413)
        }
        return step.value
      }
    },
    async close() {
      if (!finished) {
        finished = true
        await reader.cancel().catch(() => {})
      }
    },
  }
}

async function openTarReader(data: ArchiveInput) {
  if (!data) {
    return {
      async next(): Promise<Uint8Array | null> { return null },
      async close() {},
    }
  }
  if (data instanceof Uint8Array) {
    if (!isGzip(data)) {
      if (data.byteLength > LIMITS.unpacked) throw new ImportError("The unpacked archive is too large.", 413)
      let served = false
      return {
        async next(): Promise<Uint8Array | null> {
          if (served || data.byteLength === 0) return null
          served = true
          return data
        },
        async close() {},
      }
    }
    const view = toArrayBufferView(data)
    let srcAt = 0
    const compressed = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        if (srcAt >= view.byteLength) {
          controller.close()
          return
        }
        const end = Math.min(srcAt + GZIP_FEED_CHUNK, view.byteLength)
        controller.enqueue(view.subarray(srcAt, end))
        srcAt = end
      },
    })
    return openDecompressedReader(compressed)
  }

  const srcReader = data.getReader()
  const initial: Uint8Array[] = []
  let initialBytes = 0
  let streamEnded = false
  try {
    while (initialBytes < 2) {
      const step = await srcReader.read()
      if (step.done) {
        streamEnded = true
        break
      }
      if (step.value.byteLength === 0) continue
      initial.push(step.value)
      initialBytes += step.value.byteLength
    }
  } catch (error) {
    await srcReader.cancel().catch(() => {})
    if (error instanceof ImportError) throw error
    throw new ImportError(CORRUPT_TAR, 422)
  }

  if (initialBytes === 0) {
    return {
      async next(): Promise<Uint8Array | null> { return null },
      async close() {},
    }
  }

  let first: Uint8Array
  if (initial.length === 1) {
    first = initial[0]!
  } else {
    first = new Uint8Array(initialBytes)
    let at = 0
    for (const part of initial) {
      first.set(part, at)
      at += part.byteLength
    }
  }

  if (!isGzip(first)) {
    const maxMb = Math.round(LIMITS.unpacked / 1024 ** 2) || 1
    if (first.byteLength > LIMITS.unpacked) {
      await srcReader.cancel().catch(() => {})
      throw new ImportError(`The unpacked archive is larger than ${maxMb} MB, which is more than Everyplace imports.`, 413)
    }
    let servedFirst = false
    let totalRead = first.byteLength
    let finished = streamEnded
    return {
      async next(): Promise<Uint8Array | null> {
        if (!servedFirst) {
          servedFirst = true
          return first
        }
        if (finished) return null
        for (;;) {
          let step: ReadableStreamReadResult<Uint8Array>
          try {
            step = await srcReader.read()
          } catch (error) {
            finished = true
            if (error instanceof ImportError) throw error
            throw new ImportError(CORRUPT_TAR, 422)
          }
          if (step.done) {
            finished = true
            return null
          }
          if (step.value.byteLength === 0) continue
          totalRead += step.value.byteLength
          if (totalRead > LIMITS.unpacked) {
            finished = true
            await srcReader.cancel().catch(() => {})
            throw new ImportError(`The unpacked archive is larger than ${maxMb} MB, which is more than Everyplace imports.`, 413)
          }
          return step.value
        }
      },
      async close() {
        if (!finished) {
          finished = true
          await srcReader.cancel().catch(() => {})
        }
      },
    }
  }

  let sourceError: ImportError | undefined
  let ended = streamEnded
  const compressed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(toArrayBufferView(first))
      if (ended) controller.close()
    },
    async pull(controller) {
      if (ended) {
        controller.close()
        return
      }
      for (;;) {
        try {
          const step = await srcReader.read()
          if (step.done) {
            ended = true
            controller.close()
            return
          }
          if (step.value.byteLength === 0) continue
          controller.enqueue(toArrayBufferView(step.value))
          return
        } catch (error) {
          ended = true
          if (error instanceof ImportError) sourceError = error
          controller.error(error)
          return
        }
      }
    },
    async cancel() {
      if (!ended) {
        ended = true
        await srcReader.cancel().catch(() => {})
      }
    },
  })
  return openDecompressedReader(compressed, () => sourceError)
}

/** Unpacks a tar or gzipped tar, streaming headers and keeping bytes only for the paths `keep` wants. */
export async function untar(data: ArchiveInput, keep: (path: string) => boolean, maxFileSize = LIMITS.unpacked): Promise<TarFile[]> {
  const source = await openTarReader(data)
  const headerBuf = new Uint8Array(TAR_BLOCK)
  let chunk: Uint8Array = EMPTY_BYTES
  let offset = 0

  const pull = async (): Promise<boolean> => {
    const next = await source.next()
    if (!next) {
      chunk = EMPTY_BYTES
      offset = 0
      return false
    }
    chunk = next
    offset = 0
    return true
  }

  const readHeaderSlow = async (): Promise<Uint8Array | null> => {
    let filled = 0
    while (filled < TAR_BLOCK) {
      const avail = chunk.byteLength - offset
      if (avail === 0) {
        if (!(await pull())) {
          if (filled === 0) return null
          throw new ImportError(CORRUPT_TAR, 422)
        }
        continue
      }
      const take = Math.min(TAR_BLOCK - filled, avail)
      headerBuf.set(chunk.subarray(offset, offset + take), filled)
      offset += take
      filled += take
    }
    return headerBuf
  }

  const skipSlow = async (bytes: number): Promise<void> => {
    let remaining = bytes
    while (remaining > 0) {
      const avail = chunk.byteLength - offset
      if (avail === 0) {
        if (!(await pull())) throw new ImportError(CORRUPT_TAR, 422)
        continue
      }
      const take = remaining < avail ? remaining : avail
      offset += take
      remaining -= take
    }
  }

  const readExact = async (bytes: number): Promise<Uint8Array> => {
    const out = new Uint8Array(bytes)
    let filled = 0
    while (filled < bytes) {
      const avail = chunk.byteLength - offset
      if (avail === 0) {
        if (!(await pull())) throw new ImportError(CORRUPT_TAR, 422)
        continue
      }
      const take = Math.min(bytes - filled, avail)
      out.set(chunk.subarray(offset, offset + take), filled)
      offset += take
      filled += take
    }
    return out
  }

  const files: TarFile[] = []
  let nextPax: PaxHeader | undefined
  let globalPax: PaxHeader | undefined
  let nextLongName: string | undefined

  try {
    for (;;) {
      let header: Uint8Array | null
      if (chunk.byteLength - offset >= TAR_BLOCK) {
        header = chunk.subarray(offset, offset + TAR_BLOCK)
        offset += TAR_BLOCK
      } else {
        header = await readHeaderSlow()
      }
      if (!header) break
      if (isZeroBlock(header)) {
        offset = chunk.byteLength
        while (await pull()) offset = chunk.byteLength
        break
      }
      if (!validTarChecksum(header)) throw new ImportError(CORRUPT_TAR, 422)
      const rawSize = parseTarSize(header)
      if (rawSize === null) throw new ImportError(CORRUPT_TAR, 422)
      const typeflag = header[156]!

      if (typeflag === 0x78 /* x */ || typeflag === 0x67 /* g */) {
        if (rawSize > MAX_TAR_METADATA) throw new ImportError(CORRUPT_TAR, 422)
        const payload = rawSize === 0 ? EMPTY_BYTES : await readExact(rawSize)
        const pad = (TAR_BLOCK - (rawSize % TAR_BLOCK)) % TAR_BLOCK
        if (pad > 0) {
          if (chunk.byteLength - offset >= pad) offset += pad
          else await skipSlow(pad)
        }
        const parsed = parsePaxRecords(payload)
        if (typeflag === 0x78) {
          nextPax = parsed
        } else {
          nextPax = undefined
          globalPax = { ...globalPax, ...parsed }
        }
        continue
      }

      if (typeflag === 0x4c /* L */ || typeflag === 0x4e /* N */) {
        if (rawSize > MAX_TAR_METADATA) throw new ImportError(CORRUPT_TAR, 422)
        const payload = rawSize === 0 ? EMPTY_BYTES : await readExact(rawSize)
        const pad = (TAR_BLOCK - (rawSize % TAR_BLOCK)) % TAR_BLOCK
        if (pad > 0) {
          if (chunk.byteLength - offset >= pad) offset += pad
          else await skipSlow(pad)
        }
        nextLongName = headerDecoder.decode(payload).replace(/\0+$/, "")
        continue
      }

      const size = nextPax?.size ?? globalPax?.size ?? rawSize
      const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
      const totalSkip = size + pad
      const isFile = typeflag === 0 || typeflag === 0x30 /* 0 */
      if (!isFile) {
        nextPax = undefined
        nextLongName = undefined
        if (chunk.byteLength - offset >= totalSkip) offset += totalSkip
        else await skipSlow(totalSkip)
        continue
      }

      let rawPath: string
      if (nextPax?.path !== undefined) {
        rawPath = nextPax.path
      } else if (nextLongName !== undefined) {
        rawPath = nextLongName
      } else if (globalPax?.path !== undefined) {
        rawPath = globalPax.path
      } else {
        const baseName = readCString(header, 0, 100)
        const prefix = isUstar(header) && header[345] !== 0 ? readCString(header, 345, 155) : ""
        rawPath = prefix ? (prefix.endsWith("/") ? prefix + baseName : `${prefix}/${baseName}`) : baseName
      }
      nextPax = undefined
      nextLongName = undefined

      if (!rawPath) {
        if (chunk.byteLength - offset >= totalSkip) offset += totalSkip
        else await skipSlow(totalSkip)
        continue
      }
      const name = sanitizeTarPath(rawPath)
      if (size <= maxFileSize && keep(name)) {
        const entryData = size === 0 ? undefined : await readExact(size)
        if (pad > 0) {
          if (chunk.byteLength - offset >= pad) offset += pad
          else await skipSlow(pad)
        }
        files.push({ name, type: "file", size, data: entryData })
      } else if (chunk.byteLength - offset >= totalSkip) {
        offset += totalSkip
      } else {
        await skipSlow(totalSkip)
      }
    }
    return files
  } finally {
    await source.close()
  }
}

export const skillSlug = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 64)
    .replace(/-$/, "")

export function skillName(body: string, folder: string) {
  return skillSlug(skillFields(body).name || folder) || "skill"
}

const decoder = new TextDecoder("utf-8", { fatal: true })

/**
 * Every SKILL.md under `base` in an archive. The archive's top folder (`package/` on npm, `repo-sha/` on
 * GitHub) is dropped when `stripTop`. Skills inside node_modules or .git are skipped; when two share a name,
 * the one nearer the top wins, as an `.agents/skills` copy of `skills/x` does not count twice.
 */
export async function skillsInArchive(data: ArchiveInput, options: { base: string; stripTop: boolean; source: (dir: string) => string }) {
  const base = options.base ? `${options.base}/` : ""
  const relative = (name: string) => {
    const path = name.replace(/^\.\//, "")
    return options.stripTop ? path.slice(path.indexOf("/") + 1) : path
  }
  const wanted = (name: string) => {
    const path = relative(name)
    if (!path.startsWith(base) || !(path === "SKILL.md" || path.endsWith("/SKILL.md"))) return false
    const parts = path.split("/")
    return parts.length <= LIMITS.depth && !parts.some((part) => part === "node_modules" || part === ".git")
  }
  const files = await untar(data, wanted, LIMITS.skillFile)
  const found = new Map<string, ImportedSkill & { depth: number }>()
  for (const file of files.sort((a, b) => a.name.split("/").length - b.name.split("/").length || a.name.localeCompare(b.name))) {
    if (!file.data || file.data.byteLength > LIMITS.skillFile) continue
    let body: string
    try {
      body = decoder.decode(file.data)
    } catch {
      continue
    }
    const path = relative(file.name)
    const dir = path.split("/").slice(0, -1).join("/")
    const name = skillName(body, dir.split("/").pop() || "skill")
    if (found.has(name)) continue
    found.set(name, { name, body, source: options.source(dir), depth: path.split("/").length })
    if (found.size >= LIMITS.skills) break
  }
  return [...found.values()].map(({ name, body, source }) => ({ name, body, source }))
}

/** Index entries as https://agentskills.io discovery v0.1 (`files`) and v0.2 (`type` + `url` + `digest`) write them. */
export type IndexEntry =
  | { name: string; type: "skill-md"; url: string; digest?: string }
  | { name: string; type: "archive"; url: string; digest?: string }
  | { name: string; type: "files"; url: string }

export function indexEntries(index: unknown, indexUrl: string): IndexEntry[] {
  const skills = (index as { skills?: unknown })?.skills
  if (!Array.isArray(skills)) throw new ImportError("That index has no skills list.", 422)
  const entries: IndexEntry[] = []
  for (const raw of skills.slice(0, LIMITS.skills)) {
    const entry = raw as { name?: unknown; type?: unknown; url?: unknown; digest?: unknown; files?: unknown }
    if (typeof entry?.name !== "string" || !SEGMENT.test(entry.name)) continue
    const digest = typeof entry.digest === "string" ? entry.digest : undefined
    if (typeof entry.url === "string") {
      if (!URL.canParse(entry.url, indexUrl)) continue
      const url = new URL(entry.url, indexUrl)
      if (url.protocol !== "https:") continue
      const type = entry.type === "skill-md" || /\.md$/i.test(url.pathname) ? "skill-md" : "archive"
      entries.push({ name: entry.name, type, url: url.toString(), digest })
    } else if (Array.isArray(entry.files) && entry.files.includes("SKILL.md")) {
      entries.push({ name: entry.name, type: "files", url: new URL(`${encodeURIComponent(entry.name)}/SKILL.md`, indexUrl).toString() })
    }
  }
  return entries
}

export async function checkDigest(data: Uint8Array, digest: string | undefined, name: string) {
  if (!digest?.startsWith("sha256:")) return
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource))
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")
  if (hex !== digest.slice(7).toLowerCase()) throw new ImportError(`The download of ${name} doesn't match the digest its index gives.`, 422)
}
