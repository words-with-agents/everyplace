import { deepStrictEqual, strictEqual } from "node:assert"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { availableUpdates, changedFiles, skillFiles } from "../app/utils/skill-review.ts"
import { skillSource } from "../app/utils/skill-source.ts"

test("review includes added and removed empty files and omits unchanged references", () => {
  const skill = { name: "test", body: "same", files: { "empty.md": "", "references/list.md": "ok" } }
  deepStrictEqual(changedFiles(skill, { ...skill, files: { "new.md": "", "references/list.md": "ok" } }), [
    { path: "empty.md", before: "", after: undefined },
    { path: "new.md", before: undefined, after: "" },
  ])
})

test("review compares SKILL.md and changes in nested files verbatim", () => {
  deepStrictEqual(changedFiles(
    { name: "test", body: "intro", files: { "scripts/test.sh": "ls" } },
    { name: "test", body: "intro\n", files: { "scripts/test.sh": "ls -l" } },
  ), [
    { path: "SKILL.md", before: "intro", after: "intro\n" },
    { path: "scripts/test.sh", before: "ls", after: "ls -l" },
  ])
})

test("an invitation preview shows SKILL.md and each attached file, including empty files", () => {
  const skill = { name: "test", body: "Review this", files: { "references/notes.md": "", "scripts/check.sh": "ls" } }
  deepStrictEqual([...skillFiles(skill)], [["SKILL.md", "Review this"], ["references/notes.md", ""], ["scripts/check.sh", "ls"]])
})

test("only pinned skills with a newer version show an update", () => {
  deepStrictEqual(availableUpdates([
    { itemId: "new", version: 2, latest: 3, following: false },
    { itemId: "current", version: 3, latest: 3, following: false },
    { itemId: "following", version: 2, latest: 3, following: true },
  ]), new Map([["new", 3]]))
})

test("the skill tree groups by repository, package or index, independent of paths and versions", () => {
  const sources = [
    "github:team/tools/skills/review#main", "github:team/tools/docs#v2", "github:other/tools",
    "npm:@studio/tools@2.0.0/skills/notes", "npm:demo/skills/review", "index:https://example.org/skills",
    "file:skillrc-local:abc", "", "org:design", "github:legacy",
  ]
  deepStrictEqual(sources.map(source => skillSource({ source }).label), [
    "team/tools", "team/tools", "other/tools", "@studio/tools", "demo", "example.org",
    "Imported files", "Written here", "design", "github:legacy",
  ])
  deepStrictEqual(skillSource({ source: "", shared: true }).label, "Shared with me")
})

test("the skill tree keeps same-host indexes and a same-named package separate", () => {
  const sources = [
    "index:https://example.org/skills", "index:https://example.org/other", "npm:example.org",
    "index:https://EXAMPLE.ORG/skills", "npm:example.org@2/skills/demo",
  ]
  deepStrictEqual(sources.map(source => skillSource({ source }).key), [
    "index:https://example.org/skills", "index:https://example.org/other", "npm:example.org",
    "index:https://example.org/skills", "npm:example.org",
  ])
})

/** Mounts SkillLibraryControls without its template. `calls` lists its requests, and `summary` and `list` answer them. */
async function controls(t: TestContext) {
  const filename = "SkillLibraryControls.vue"
  const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename })
  const { code } = transformSync(`import { computed, onMounted, ref, shallowRef, watch } from "vue";\n${script.content}`, { loader: "ts", format: "cjs" })
  const mod: { exports: { default?: any } } = { exports: {} }
  const calls: string[] = []
  const loaded: unknown[] = []
  const answers = {
    summary: async (): Promise<unknown> => ({ invitations: 0, skills: [] }),
    list: async (): Promise<unknown> => ({ invitations: [], skills: [], tokens: [] }),
  }
  const pending = vue.shallowRef<string>()
  let focus!: () => void
  const globals = {
    $fetch(path: string, options?: object) {
      strictEqual(options, undefined)
      calls.push(`GET ${path}`)
      return answers.summary()
    },
    useEventListener(event: string, handler: () => void) {
      strictEqual(event, "focus")
      focus = handler
    },
    useSkillActions: () => ({
      pending,
      error: vue.ref(""),
      async run({ action }: { action: string }) {
        calls.push(action)
        pending.value = action
        return answers.list().finally(() => { pending.value = undefined })
      },
    }),
    useRequestURL: () => ({ origin: "https://everyplace.test" }),
    useRuntimeConfig: () => ({ public: { everyplaceCliArchive: "" } }),
  }
  new Function("require", "module", ...Object.keys(globals), code)(
    (name: string) => (name === "vue" ? vue : {}),
    mod,
    ...Object.values(globals),
  )
  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const workspace = vue.shallowRef({ id: "ws_1", name: "Work", revision: 5 })
  const child = vue.ref<any>()
  const Controls = { ...mod.exports.default, render: () => null }
  const app = renderer.createApp({
    setup() {
      return () => vue.h(Controls, { ref: child, workspace: workspace.value, onLoaded: (skills: unknown) => loaded.push(skills) })
    },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return {
    calls, loaded, answers, workspace, pending, settle,
    focus: () => focus(),
    state: () => child.value.$.setupState,
    async mount() {
      app.mount({} as any)
      t.after(() => app.unmount())
      await settle()
    },
  }
}
const SUMMARY = "GET /api/workspaces/ws_1/skills"

test("SkillLibraryControls asks for the summary until its dialog opens, and not for an unchanged profile", async (t) => {
  const page = await controls(t)
  await page.mount()
  deepStrictEqual(page.calls, [SUMMARY])

  // Polling replaces the workspace object reference with the same id and revision -> must NOT refetch.
  page.workspace.value = { id: "ws_1", name: "Work", revision: 5 }
  await page.settle()
  deepStrictEqual(page.calls, [SUMMARY])

  // Actual revision bump while closed -> refetches once.
  page.workspace.value = { id: "ws_1", name: "Work", revision: 6 }
  await page.settle()
  deepStrictEqual(page.calls, [SUMMARY, SUMMARY])

  page.focus()
  strictEqual(page.pending.value, undefined, "the button stays enabled")
  await page.settle()
  deepStrictEqual(page.calls.splice(0), [SUMMARY, SUMMARY, SUMMARY])

  // Opening the modal loads the library once; revision bumps while open do not double-fetch.
  page.state().open = true
  await page.settle()
  deepStrictEqual(page.calls, ["list"])
  page.workspace.value = { id: "ws_1", name: "Work", revision: 7 }
  await page.settle()
  deepStrictEqual(page.calls, ["list"])

  page.focus()
  await page.settle()
  deepStrictEqual(page.calls, ["list", "list"])
})

test("the invitation badge and update marks follow the summary, and a late or failed one changes nothing", async (t) => {
  const page = await controls(t)
  const pinned = { itemId: "s1", version: 1, latest: 2, following: false }
  page.answers.summary = async () => ({ invitations: 2, skills: [pinned] })
  await page.mount()
  strictEqual(page.state().count, 2)
  deepStrictEqual(page.loaded, [[pinned]])

  page.answers.summary = async () => { throw new Error("offline") }
  page.focus()
  await page.settle()
  strictEqual(page.state().count, 2)
  strictEqual(page.loaded.length, 1)

  const late = Promise.withResolvers<unknown>()
  page.answers.summary = () => late.promise
  page.focus()
  page.answers.list = async () => ({ invitations: [{}], skills: [], tokens: [] })
  page.state().open = true
  await page.settle()
  strictEqual(page.state().count, 1)
  late.resolve({ invitations: 9, skills: [pinned] })
  await page.settle()
  strictEqual(page.state().count, 1)
  deepStrictEqual(page.loaded, [[pinned], []])
})
