// Run with node scripts/update-connection-catalog.mjs to refresh the public Executor snapshot.
import { writeFile } from "node:fs/promises"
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
  if (!/^icons\/[a-f0-9]{16}\.(png|svg|webp)$/.test(src)) throw new Error(`Unexpected icon for ${id}`)
  const label = (category || "Other").replace(/\b(ai|crm|sms|it|hr|url)\b|^./g, word => word.toUpperCase())
  catalog.set(id, JSON.stringify({ id, name, category: label, icon: logos.length }))
  logos.push(src)
}

// Rasterize the brand marks once so browsing apps never requests logos from Executor.
const size = 40
const layers = []
for (let offset = 0; offset < logos.length; offset += 8) {
  const batch = logos.slice(offset, offset + 8)
  await Promise.all(batch.map(async (path, index) => {
    const response = await download(path)
    // Some SVGs only specify a large viewBox (Ipdata.co is 24400 × 29689).
    const source = path.endsWith(".svg")
      ? Buffer.from((await response.text()).replace(/^<svg (?![^>]*\b(?:width|height)=)/, `<svg width="${size}" height="${size}" `))
      : await response.arrayBuffer()
    const input = await sharp(source).resize(size, size, { fit: "contain", background: "#0000" }).png().toBuffer()
    const slot = (offset + index) % logosPerSheet
    layers[offset + index] = { input, left: slot % logosPerSide * size, top: Math.floor(slot / logosPerSide) * size }
  }))
}
const side = size * logosPerSide
const create = { width: side, height: side, channels: 4, background: "#0000" }
for (let offset = 0; offset < layers.length; offset += logosPerSheet) {
  const sheet = layers.slice(offset, offset + logosPerSheet)
  const sprite = await sharp({ create }).composite(sheet).webp({ quality: 85 }).toBuffer()
  await writeFile(new URL(`../public/executor-logos-${offset / logosPerSheet}.webp`, import.meta.url), sprite)
}
await writeFile(new URL("../public/executor-catalog.json", import.meta.url), `[\n${[...catalog.values()].join(",\n")}\n]\n`)
