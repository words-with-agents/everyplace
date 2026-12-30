import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { blockIn } from "./agent-files.mjs"
import { hash, manifestFile, readCachedManifest, readLink, regularFile, writeFile } from "./files.mjs"

// The manifest is saved after a run's last change. A power cut or a full disk before that would leave files it doesn't
// know, which then look like the person's. So a run goes through its work twice. The first time it changes nothing, and
// the manifest it would end with is saved as `pending` in the one there is. The next run or `unpair` takes from it only
// what is on disk exactly like that. The manifest saved at the end has no `pending`.

const attempt = (work) => { try { return work() } catch {} }

/** Makes a run's changes. `id` names its temporary files. */
const writer = id => ({
  write: (path, data, mode) => writeFile(path, data, mode, id),
  remove: rmSync,
  removeDir: rmdirSync,
  makeDir: path => mkdirSync(path, { recursive: true }),
  link: symlinkSync,
  replaceLink(target, link) {
    const staged = join(dirname(link), `.everyplace-${id}`)
    symlinkSync(target, staged, "dir")
    try { renameSync(staged, link) } finally { rmSync(staged, { force: true }) }
  },
})

/** Takes the place of a writer and only knows whether there was something to change. */
export function planner() {
  const plan = { changes: false }
  for (const name of Object.keys(writer())) plan[name] = () => { plan.changes = true }
  return plan
}

function recover(store, { pending, ...old }) {
  const { id, files = {}, modes = {}, links = {}, global = old.global ?? {} } = pending
  const manifest = { ...old, files: { ...old.files }, modes: { ...old.modes }, links: { ...old.links }, global: { ...old.global } }
  const blocks = Object.keys({ ...old.global, ...global })
  const written = [...Object.keys(files).map(rel => join(store, rel)), ...Object.keys(links), ...blocks]
  for (const dir of new Set(written.map(path => dirname(path)))) attempt(() => rmSync(join(dir, `.everyplace-${id}`), { force: true }))
  for (const [rel, digest] of Object.entries(files)) attempt(() => {
    const path = join(store, rel)
    if (!regularFile(store, rel) || hash(readFileSync(path)) !== digest) return
    if (modes[rel] !== undefined && (lstatSync(path).mode & 0o7777) !== modes[rel]) return
    manifest.files[rel] = digest
    manifest.modes[rel] = modes[rel]
  })
  for (const [link, target] of Object.entries(links)) attempt(() => { if (readLink(link) === target) manifest.links[link] = target })
  for (const file of blocks) attempt(() => { if (blockIn(file) === global[file]) manifest.global[file] = global[file] })
  return manifest
}

const adds = (next = {}, old = {}) => Object.entries(next).some(([key, value]) => value && value !== old[key])

/** The manifest of `store`, if any, with what an interrupted run wrote. `raw` is its text, or `null` when it has to be saved again. */
export function openManifest(store) {
  const cached = readCachedManifest(store)
  const cut = cached?.parsed.pending
  // The manifest's own temporary file has a fixed name, because a cut in its first save leaves no `pending` that names it.
  rmSync(join(store, ".everyplace-manifest"), { force: true })
  const saved = {
    parsed: cut ? recover(store, cached.parsed) : cached?.parsed,
    raw: cached && !cut ? cached.raw : null,
    save(manifest) {
      const text = JSON.stringify(manifest, null, 2) + "\n"
      if (text !== saved.raw) writeFile(manifestFile(store), text, 0o600, "manifest")
    },
    /** Saves the manifest a run would end with and returns its writer. A full disk only stops a run that adds something. */
    begin(next) {
      const old = saved.parsed ?? { files: {}, links: {} }
      const id = randomUUID()
      saved.raw = null
      try {
        saved.save({ ...old, pending: { id, ...next } })
      } catch (error) {
        if (["files", "modes", "links", "global"].some(part => adds(next[part], old[part]))) throw error
      }
      return writer(id)
    },
  }
  return saved
}
