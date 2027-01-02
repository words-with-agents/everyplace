// Run with `node scripts/update-connection-catalog.mjs` to refresh the public Executor snapshot,
// or `node scripts/update-connection-catalog.mjs --repack` to reorder and re-tile local sprites offline.
import { createHash } from "node:crypto"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { logoStyle } from "unlogo"
import { analyzeLogo } from "unlogo/server"
import sharp from "sharp"
import { plugins } from "../packages/ai-plugins/src/index.ts"
import { groupApps } from "../app/utils/app-groups.ts"
import { decodeCatalogSnapshot, encodeCatalogSnapshot, logosPerSheet, logosPerSide } from "../app/utils/connection-catalog.ts"
import docsProviders from "./plugin-catalog-docs.json" with { type: "json" }

const size = 40
const webpOptions = { quality: 80, effort: 6 }
const spritePrefixes = ["executor-logos", "executor-logos-dark"]
const guidedSkillDefaults = ["granola", "wispr-flow", "gmail", "notion", "linear", "todoist", "slack", "google-sheets"]
const featuredIds = new Set([
  ...plugins.map(plugin => plugin.id),
  ...Object.keys(docsProviders),
  ...guidedSkillDefaults,
])

const publicDir = new URL("../public/", import.meta.url)
const compactUrl = new URL("../public/executor-catalog.v2.json", import.meta.url)
const catalogUrl = new URL("../public/executor-catalog.json", import.meta.url)
const platesUrl = new URL("../app/utils/logo-plates.json", import.meta.url)
const connectionCatalogUrl = new URL("../app/utils/connection-catalog.ts", import.meta.url)

// Pack verified /catalog plugins and GuidedSkill defaults onto sheet 0, then group remaining apps
// contiguously by AppPicker group while preserving relative order inside each bucket.
export function orderCatalogApps(apps) {
  const featured = []
  const remaining = []
  for (const app of apps) {
    if (featuredIds.has(app.id)) featured.push(app)
    else remaining.push(app)
  }
  const grouped = groupApps(remaining)
  grouped.delete("All")
  return [...featured, ...[...grouped.values()].flat()]
}

export function hashSpriteSheets(sheetsByPrefix) {
  const hash = createHash("sha256")
  for (const prefix of spritePrefixes) {
    const buffers = sheetsByPrefix.get(prefix) ?? []
    for (let sheet = 0; sheet < buffers.length; sheet++) {
      hash.update(`${prefix}:${sheet}\0`)
      hash.update(buffers[sheet])
    }
  }
  return hash.digest("hex").slice(0, 8)
}

async function writeOutputs(entries, whitePlates, sheetsByPrefix) {
  const sheetCount = Math.ceil(entries.length / logosPerSheet)
  for (const prefix of spritePrefixes) {
    const buffers = sheetsByPrefix.get(prefix)
    for (let sheet = 0; sheet < buffers.length; sheet++) {
      await writeFile(new URL(`${prefix}-${sheet}.webp`, publicDir), buffers[sheet])
    }
  }
  // Remove any stale higher-indexed sheets if the grid or catalog shrunk.
  for (const file of await readdir(publicDir)) {
    const match = file.match(/^executor-logos(?:-dark)?-(\d+)\.webp$/)
    if (match && Number(match[1]) >= sheetCount) await rm(new URL(file, publicDir))
  }

  const version = hashSpriteSheets(sheetsByPrefix)
  const source = await readFile(connectionCatalogUrl, "utf8")
  const updated = source.replace(
    /^export const logoSpriteVersion = "[^"]*"$/m,
    `export const logoSpriteVersion = "${version}"`,
  )
  if (!updated.includes(`export const logoSpriteVersion = "${version}"`)) {
    throw new Error("Could not update logoSpriteVersion in app/utils/connection-catalog.ts")
  }
  await writeFile(connectionCatalogUrl, updated)
  await writeFile(platesUrl, JSON.stringify([...whitePlates].sort((a, b) => a - b)) + "\n")
  const snapshot = entries.map((entry, icon) => ({
    id: entry.id,
    name: entry.name,
    category: entry.category,
    icon,
  }))
  // Open tabs from earlier deployments still load the array at the original URL.
  const lines = snapshot.map(app => JSON.stringify(app))
  await writeFile(catalogUrl, `[\n${lines.join(",\n")}\n]\n`)
  await writeFile(compactUrl, `${JSON.stringify(encodeCatalogSnapshot(snapshot))}\n`)
  return { count: entries.length, sheetCount, version }
}

async function encodeSheets(sheetCount, renderSheet) {
  const results = Array.from({ length: sheetCount })
  for (let offset = 0; offset < sheetCount; offset += 4) {
    const batch = Array.from({ length: Math.min(4, sheetCount - offset) }, (_, i) => offset + i)
    await Promise.all(batch.map(async sheet => {
      results[sheet] = await renderSheet(sheet)
    }))
  }
  return results
}

async function repackLocal() {
  const existing = decodeCatalogSnapshot(JSON.parse(await readFile(compactUrl, "utf8")))
  const oldPlates = new Set(JSON.parse(await readFile(platesUrl, "utf8")))
  const seenIcons = new Set()
  for (const app of existing) {
    if (!Number.isInteger(app.icon) || app.icon < 0 || app.icon >= existing.length || seenIcons.has(app.icon)) {
      throw new Error(`Invalid existing icon index for ${app.id}: ${app.icon}`)
    }
    seenIcons.add(app.icon)
  }

  const meta = await sharp(new URL("executor-logos-0.webp", publicDir).pathname).metadata()
  if (!meta.width || meta.width !== meta.height || meta.width % size !== 0) {
    throw new Error(`Unexpected existing sprite sheet dimensions: ${meta.width}x${meta.height}`)
  }
  const sourcePerSide = meta.width / size
  const sourcePerSheet = sourcePerSide ** 2
  const sourceSheetCount = Math.ceil(existing.length / sourcePerSheet)
  const sourceWidth = sourcePerSide * size

  const ordered = orderCatalogApps(existing)
  const whitePlates = []
  for (let icon = 0; icon < ordered.length; icon++) {
    if (oldPlates.has(ordered[icon].icon)) whitePlates.push(icon)
  }

  const targetSheetCount = Math.ceil(ordered.length / logosPerSheet)
  const targetWidth = logosPerSide * size
  const sheetsByPrefix = new Map()

  const unchanged = sourcePerSide === logosPerSide && ordered.every((app, icon) => app.icon === icon)
  for (const prefix of spritePrefixes) {
    // Preserve the original bytes to avoid another lossy WebP generation.
    if (unchanged) {
      const buffers = await Promise.all(Array.from({ length: sourceSheetCount }, (_, sheet) =>
        readFile(new URL(`${prefix}-${sheet}.webp`, publicDir))))
      sheetsByPrefix.set(prefix, buffers)
      continue
    }
    const sourceRaw = await Promise.all(Array.from({ length: sourceSheetCount }, async (_, sheet) => {
      const { data, info } = await sharp(new URL(`${prefix}-${sheet}.webp`, publicDir).pathname)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true })
      if (info.width !== sourceWidth || info.height !== sourceWidth) {
        throw new Error(`Unexpected sheet dimensions for ${prefix}-${sheet}.webp: ${info.width}x${info.height}`)
      }
      return data
    }))

    const encoded = await encodeSheets(targetSheetCount, async sheet => {
      const canvas = Buffer.alloc(targetWidth * targetWidth * 4)
      const start = sheet * logosPerSheet
      const end = Math.min(start + logosPerSheet, ordered.length)
      for (let icon = start; icon < end; icon++) {
        const oldIcon = ordered[icon].icon
        const oldSheet = Math.floor(oldIcon / sourcePerSheet)
        const oldSlot = oldIcon % sourcePerSheet
        const srcX = (oldSlot % sourcePerSide) * size
        const srcY = Math.floor(oldSlot / sourcePerSide) * size
        const src = sourceRaw[oldSheet]

        const slot = icon - start
        const dstX = (slot % logosPerSide) * size
        const dstY = Math.floor(slot / logosPerSide) * size
        for (let row = 0; row < size; row++) {
          const srcOffset = ((srcY + row) * sourceWidth + srcX) * 4
          const dstOffset = ((dstY + row) * targetWidth + dstX) * 4
          src.copy(canvas, dstOffset, srcOffset, srcOffset + size * 4)
        }
      }
      return sharp(canvas, { raw: { width: targetWidth, height: targetWidth, channels: 4 } })
        .webp(webpOptions)
        .toBuffer()
    })
    sheetsByPrefix.set(prefix, encoded)
  }

  return writeOutputs(ordered, whitePlates, sheetsByPrefix)
}

async function download(path) {
  const response = await fetch(`https://catalog.executor.sh/${path}`, { redirect: "error" })
  if (!response.ok) throw new Error(`Executor returned ${response.status} for ${path}`)
  return response
}

async function rasterize(path) {
  const response = await download(path)
  // Some SVGs only specify a large viewBox (Ipdata.co is 24400 × 29689).
  const source = path.endsWith(".svg")
    ? Buffer.from((await response.text()).replace(/^<svg (?![^>]*\b(?:width|height)=)/, `<svg width="${size}" height="${size}" `))
    : await response.arrayBuffer()
  return sharp(source).resize(size, size, { fit: "contain", background: "#0000" }).png().toBuffer()
}

async function syncFromExecutor() {
  const { apps } = await (await download("index.json")).json()
  const seen = new Set()
  const entries = []
  for (const { id, name, category, package: pkg, icons } of apps) {
    if (!pkg.startsWith("@executor.sh/") || seen.has(id)) continue
    seen.add(id)
    const { src } = icons.find(icon => icon.theme !== "dark")
    const dark = icons.find(icon => icon.theme === "dark")?.src ?? src
    if (![src, dark].every(path => /^icons\/[a-f0-9]{16}\.(png|svg|webp)$/.test(path))) {
      throw new Error(`Unexpected icon for ${id}`)
    }
    const label = (category || "Other").replace(/\b(ai|crm|sms|it|hr|url)\b|^./g, word => word.toUpperCase())
    entries.push({ id, name, category: label, src, dark })
  }

  const ordered = orderCatalogApps(entries)
  const layers = []
  const darkLayers = []
  const whitePlates = []
  for (let offset = 0; offset < ordered.length; offset += 8) {
    const batch = ordered.slice(offset, offset + 8)
    await Promise.all(batch.map(async ({ src, dark }, index) => {
      const icon = offset + index
      const slot = icon % logosPerSheet
      const position = { left: (slot % logosPerSide) * size, top: Math.floor(slot / logosPerSide) * size }
      const input = await rasterize(src)
      const darkInput = dark === src ? input : await rasterize(dark)
      layers[icon] = { input, ...position }
      darkLayers[icon] = { input: darkInput, ...position }

      // Match the dark canvas in main.css. Only ship the indices that need a white backing.
      const analysis = await analyzeLogo(darkInput)
      if (logoStyle(analysis, { background: "#0a0a0a" }).backgroundColor === "#fff") whitePlates.push(icon)
    }))
  }

  const side = size * logosPerSide
  const create = { width: side, height: side, channels: 4, background: "#0000" }
  const sheetCount = Math.ceil(ordered.length / logosPerSheet)
  const sheetsByPrefix = new Map()
  for (const [prefix, images] of [["executor-logos", layers], ["executor-logos-dark", darkLayers]]) {
    const encoded = await encodeSheets(sheetCount, sheet => {
      const start = sheet * logosPerSheet
      return sharp({ create }).composite(images.slice(start, start + logosPerSheet)).webp(webpOptions).toBuffer()
    })
    sheetsByPrefix.set(prefix, encoded)
  }

  return writeOutputs(ordered, whitePlates, sheetsByPrefix)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repack = process.argv.includes("--repack")
  const result = repack ? await repackLocal() : await syncFromExecutor()
  console.log(`${repack ? "Repacked" : "Synced"} ${result.count} logos across ${result.sheetCount} sheets per theme (v=${result.version})`)
}
