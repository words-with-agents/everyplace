import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { computerColors } from "../app/utils/computer.ts"

const machines = (["tide", "mini", "tower", "server", null, null] as const).map((icon, i) => ({ id: "mc_" + i, icon }))

test("every computer gets its own color, even with the same picture", () => {
  assert.equal(new Set(computerColors(machines).values()).size, machines.length)
})

test("adding a computer keeps the colors of the others", () => {
  const before = computerColors(machines)
  const after = computerColors([...machines, { id: "mc_new", icon: "tide" }])
  for (const [id, color] of before) assert.equal(after.get(id), color)
})

test("a computer keeps its picture's color while no other uses it", () => {
  assert.equal(computerColors([machines[2]!]).get("mc_2"), computerColors(machines).get("mc_2"))
})

test("provideComputerScope skips recomputing colors on unchanged heartbeats and updates on icon or machine changes", async t => {
  let colorCalls = 0
  const source = readFileSync(new URL("../app/composables/useComputerScope.ts", import.meta.url), "utf8")
  const { code } = transformSync(
    `import { computed, inject, provide, ref, watch } from "vue";\n${source}`,
    { loader: "ts", format: "cjs" },
  )
  const mod: {
    exports: {
      provideComputerScope?: (ws: vue.Ref<unknown>) => vue.Ref<string>
      useComputerColor?: () => (id: string) => string | undefined
    }
  } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "../utils/computer" || name === "../utils/computer.ts") {
      return {
        computerColors(list: Parameters<typeof computerColors>[0]) {
          colorCalls++
          return computerColors(list)
        },
      }
    }
    return {}
  }
  new Function("require", "module", code)(load, mod)

  const makeMachines = (lastSeen: number) => machines.map((m, i) => ({
    ...m,
    name: `Computer ${i}`,
    lastSeen,
    load: { cpu: lastSeen % 100, cpuPeak: 50, memoryFreeLow: 1e9 },
  }))
  const workspace = vue.shallowRef<{ machines: ReturnType<typeof makeMachines> } | null>({
    machines: makeMachines(1_700_000_000_000),
  })

  let colorOf: ((id: string) => string | undefined) | undefined
  let scope: vue.Ref<string> | undefined
  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    setElementText() {},
    setText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const Child = vue.defineComponent({
    setup() {
      colorOf = mod.exports.useComputerColor!()
      return () => null
    },
  })
  const Parent = vue.defineComponent({
    setup() {
      scope = mod.exports.provideComputerScope!(workspace)
      return () => vue.h(Child)
    },
  })
  const app = renderer.createApp(Parent)
  app.mount({})
  t.after(() => app.unmount())

  const initialColor = colorOf!("mc_0")
  assert.ok(initialColor)
  assert.equal(colorCalls, 1)

  // Heartbeat polls with updated lastSeen/load and fresh objects must not recompute colors.
  for (let tick = 1; tick <= 5; tick++) {
    workspace.value = { machines: makeMachines(1_700_000_000_000 + tick * 20_000) }
    await vue.nextTick()
    assert.equal(colorOf!("mc_0"), initialColor)
  }
  assert.equal(colorCalls, 1)

  // Changing a machine's icon recomputes colors and reflects the new icon color.
  const next = makeMachines(1_700_000_200_000)
  next[0] = { ...next[0]!, icon: "dusk" }
  workspace.value = { machines: next }
  await vue.nextTick()
  assert.notEqual(colorOf!("mc_0"), initialColor)
  assert.equal(colorCalls, 2)

  // Adding a machine recomputes colors and keeps existing colors.
  const beforeAdd = colorOf!("mc_1")
  workspace.value = { machines: [...next, { id: "mc_extra", icon: "tide", name: "Extra", lastSeen: 1, load: { cpu: 0, cpuPeak: 0, memoryFreeLow: 1 } }] }
  await vue.nextTick()
  assert.ok(colorOf!("mc_extra"))
  assert.equal(colorOf!("mc_1"), beforeAdd)
  assert.equal(colorCalls, 3)

  // Removing the scoped machine clears scope and recomputes colors.
  scope!.value = "mc_extra"
  workspace.value = { machines: next }
  await vue.nextTick()
  assert.equal(scope!.value, "")
  assert.equal(colorOf!("mc_extra"), undefined)
  assert.equal(colorCalls, 4)
})
