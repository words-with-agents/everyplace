const PUBLIC_ASSETS_DATA = "#nitro/virtual/public-assets-data"
const FIELDS = /^type,(?:encoding,)?etag,mtime,size,path$/

/** What Nitro stores for one public file. `data` holds the file itself, with `serveStatic: "inline"` only. */
export type PublicAsset = {
  type: string
  encoding?: string
  etag: string
  mtime: string
  size: number
  path: string
  data?: string
}

// Part of the Worker, so plain JavaScript. The first read of any kind decodes every row into the proxied object.
const DECODER = `let pending = true
const lazy = (method) => (assets, ...rest) => {
  if (pending) {
    pending = false
    for (const row of rows ? rows.split("\\n") : []) {
      if (row[0] === "[") {
        const [name, asset] = JSON.parse(row)
        assets[name] = asset
        continue
      }
      const [kind, mtime, size, hash, ...words] = row.split(" ")
      const name = words.join(" ")
      const [type, encoding] = kinds[kind]
      assets[name] = {
        type,
        ...(encoding && { encoding }),
        etag: '"' + size + "-" + hash + '"',
        mtime: new Date(start + parseInt(mtime, 36)).toJSON(),
        size: parseInt(size, 16),
        path: root + name,
      }
    }
  }
  return Reflect[method](assets, ...rest)
}
export default new Proxy({}, {
  get: lazy("get"),
  has: lazy("has"),
  ownKeys: lazy("ownKeys"),
  getOwnPropertyDescriptor: lazy("getOwnPropertyDescriptor"),
})
`

/** The module source for `assets`: one short row per file, in the same order. A file that does not fit a row stays JSON. */
export function compactPublicAssets(assets: Record<string, PublicAsset>) {
  const entries = Object.entries(assets)
  const start = Math.min(...entries.map(([, asset]) => Date.parse(asset.mtime)).filter(Number.isFinite), Date.now())
  const [firstName = "", first] = entries.find(([name, asset]) => asset.path.endsWith(name)) ?? []
  const root = first ? first.path.slice(0, -firstName.length) : ""
  const kinds: [type: string, encoding?: string][] = []

  const rows = entries.map(([name, asset]) => {
    const size = asset.size.toString(16)
    const hash = asset.etag.slice(size.length + 2, -1)
    const mtime = Date.parse(asset.mtime)
    const fits = FIELDS.test(Object.keys(asset).join())
      && !/[\r\n]/.test(name)
      && /^[\w+/=-]+$/.test(hash)
      && asset.etag === `"${size}-${hash}"`
      && Number.isFinite(mtime) && new Date(mtime).toJSON() === asset.mtime
      && asset.path === root + name
    if (!fits) return JSON.stringify([name, asset])
    let kind = kinds.findIndex(([type, encoding]) => type === asset.type && encoding === asset.encoding)
    if (kind === -1) kind = kinds.push(asset.encoding ? [asset.type, asset.encoding] : [asset.type]) - 1
    return [kind, (mtime - start).toString(36), size, hash, name].join(" ")
  })

  return [
    `const rows = ${JSON.stringify(rows.join("\n"))}`,
    `const kinds = ${JSON.stringify(kinds)}`,
    `const root = ${JSON.stringify(root)}`,
    `const start = ${start}`,
    DECODER,
  ].join("\n")
}

/** Nitro embeds a JSON object with the metadata of every public file in the Worker entry. This stores the same data in short rows. */
export function nitroCompactPublicAssetsPlugin() {
  return {
    name: "everyplace:compact-public-assets",
    transform(code: string, id: string) {
      if (id !== PUBLIC_ASSETS_DATA) return
      const json = /^export default ([\s\S]*);\s*$/.exec(code)?.[1]
      if (!json) throw new Error("Nitro changed the shape of its public assets module. Update scripts/nitro-compact-public-assets.ts.")
      return { code: compactPublicAssets(JSON.parse(json)), map: null }
    },
  }
}
