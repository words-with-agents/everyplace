// Run with node scripts/update-connection-catalog.mjs to refresh the public Executor snapshot.
import { writeFile } from "node:fs/promises"
import { logoStyle } from "unlogo"
import { analyzeLogo } from "unlogo/server"
import sharp from "sharp"
import { logosPerSheet, logosPerSide } from "../app/utils/connection-catalog.ts"

async function download(path) {
  const response = await fetch(`https://catalog.executor.sh/${path}`, { redirect: "error" })
  if (!response.ok) throw new Error(`Executor returned ${response.status} for ${path}`)
  return response
}

const { apps } = await (await download("index.json")).json()
const catalog = new Map()
const logos = []
for (const { id, name, category, package: pkg, icons } of apps) {
  if (!pkg.startsWith("@executor.sh/") || catalog.has(id)) continue
  const { src } = icons.find(icon => icon.theme !== "dark")
  const dark = icons.find(icon => icon.theme === "dark")?.src ?? src
  if (![src, dark].every(path => /^icons\/[a-f0-9]{16}\.(png|svg|webp)$/.test(path))) throw new Error(`Unexpected icon for ${id}`)
  const label = (category || "Other").replace(/\b(ai|crm|sms|it|hr|url)\b|^./g, word => word.toUpperCase())
  catalog.set(id, JSON.stringify({ id, name, category: label, icon: logos.length }))
  logos.push({ src, dark })
}

// Rasterize the brand marks once so browsing apps never requests logos from Executor.
const size = 40
async function rasterize(path) {
  const response = await download(path)
  // Some SVGs only specify a large viewBox (Ipdata.co is 24400 × 29689).
  const source = path.endsWith(".svg")
    ? Buffer.from((await response.text()).replace(/^<svg (?![^>]*\b(?:width|height)=)/, `<svg width="${size}" height="${size}" `))
    : await response.arrayBuffer()
  return sharp(source).resize(size, size, { fit: "contain", background: "#0000" }).png().toBuffer()
}

const layers = []
const darkLayers = []
const whitePlates = []
for (let offset = 0; offset < logos.length; offset += 8) {
  const batch = logos.slice(offset, offset + 8)
  await Promise.all(batch.map(async ({ src, dark }, index) => {
    const icon = offset + index
    const slot = icon % logosPerSheet
    const position = { left: slot % logosPerSide * size, top: Math.floor(slot / logosPerSide) * size }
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
for (const [prefix, images] of [["executor-logos", layers], ["executor-logos-dark", darkLayers]]) {
  for (let offset = 0; offset < images.length; offset += logosPerSheet) {
    const sheet = images.slice(offset, offset + logosPerSheet)
    const sprite = await sharp({ create }).composite(sheet).webp({ quality: 85 }).toBuffer()
    await writeFile(new URL(`../public/${prefix}-${offset / logosPerSheet}.webp`, import.meta.url), sprite)
  }
}
await writeFile(new URL("../app/utils/logo-plates.json", import.meta.url), JSON.stringify(whitePlates.sort((a, b) => a - b)) + "\n")
await writeFile(new URL("../public/executor-catalog.json", import.meta.url), `[\n${[...catalog.values()].join(",\n")}\n]\n`)
