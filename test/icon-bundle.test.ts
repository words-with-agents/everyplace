import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { extname, join, relative } from "node:path"
import { test } from "node:test"
import { SHARED_ICONS } from "../shared/icons.ts"

const root = new URL("..", import.meta.url).pathname
const require = createRequire(import.meta.url)

const ICON_PATTERN = /(?<![\w-])(?:i-)?(lucide|mingcute|simple-icons)[:-]([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/g
const SCANNED_EXTENSIONS = new Set([".vue", ".jsx", ".tsx", ".md", ".mdc", ".mdx", ".yml", ".yaml"])

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, files)
    else files.push(full)
  }
  return files
}

function collectIcons(file: string): string[] {
  const source = readFileSync(file, "utf8")
  return [...source.matchAll(ICON_PATTERN)].map(match => `${match[1]}:${match[2]}`)
}

test("every icon outside scanned extensions is listed in SHARED_ICONS", () => {
  const nonScanned = new Set<string>()
  for (const dir of ["app", "shared"]) {
    for (const file of walk(join(root, dir))) {
      const rel = relative(root, file)
      if (rel === "shared/icons.ts") continue
      if (SCANNED_EXTENSIONS.has(extname(file))) continue
      for (const icon of collectIcons(file)) nonScanned.add(icon)
    }
  }
  assert.deepEqual([...SHARED_ICONS], [...nonScanned].sort())
})

test("every referenced icon exists in its installed @iconify-json collection", () => {
  const collections = new Map<string, { icons: Record<string, unknown>; aliases?: Record<string, unknown> }>()
  for (const prefix of ["lucide", "mingcute", "simple-icons"]) {
    collections.set(prefix, require(`@iconify-json/${prefix}/icons.json`))
  }

  const referenced = new Set<string>(SHARED_ICONS)
  for (const dir of ["app", "shared"]) {
    for (const file of walk(join(root, dir))) {
      for (const icon of collectIcons(file)) referenced.add(icon)
    }
  }

  const missing: string[] = []
  for (const icon of referenced) {
    const [prefix, name] = icon.split(":")
    const collection = collections.get(prefix!)
    if (!collection || !(name! in collection.icons) && !(collection.aliases && name! in collection.aliases)) {
      missing.push(icon)
    }
  }
  assert.deepEqual(missing, [])
})

test("nuxt.config.ts disables serverBundle and wires SHARED_ICONS into clientBundle", () => {
  const config = readFileSync(join(root, "nuxt.config.ts"), "utf8")
  assert.match(config, /serverBundle:\s*false\b/)
  assert.match(config, /clientBundle:\s*\{\s*scan:\s*true,\s*icons:\s*\[\.\.\.SHARED_ICONS\]/)
})
