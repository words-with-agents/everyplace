import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { skillDescription, skillFields } from "../shared/skill-fields.ts"
import * as teleproxyQuota from "../shared/teleproxy-quota.ts"
import * as teleproxy from "../shared/teleproxy.ts"
import { decodeCatalogSnapshot, encodeCatalogSnapshot } from "../app/utils/connection-catalog.ts"
import legacyCatalog from "../public/executor-catalog.json" with { type: "json" }
import rawCatalog from "../public/executor-catalog.v2.json" with { type: "json" }

test("skillFields parses large top-level YAML flow maps in linear time with full quote/nesting parity", () => {
  const entries = [
    'name: "demo-skill"',
    'description: "quoted: with, commas and {braces}"',
    "nested: { a: [1, 2, { b: 'c,d' }], e: \"x\\\"y\" }",
    "single: 'it''s: fine, ok'",
    "empty:",
    "trailing: plain value",
  ]
  for (let i = 0; i < 600; i++) {
    entries.push(`k_${i}: "val_${i}, [1, 2]"`)
  }
  const frontmatter = `---\n{ ${entries.join(", ")} }\n---\n\nBody text.\n`
  const fields = skillFields(frontmatter)
  assert.equal(fields.name, "demo-skill")
  assert.equal(fields.description, "quoted: with, commas and {braces}")
  assert.equal(skillDescription(frontmatter), "quoted: with, commas and {braces}")
})

test("executor-catalog.v2.json uses compact tuple format and round-trips losslessly", () => {
  const rawText = readFileSync(new URL("../public/executor-catalog.v2.json", import.meta.url), "utf8")
  assert.ok(rawText.length < 70_000, `expected compact catalog < 70 KB, got ${rawText.length}`)
  const decoded = decodeCatalogSnapshot(rawCatalog)
  assert.deepEqual(decoded, legacyCatalog)
  assert.ok(decoded.length > 500)
  const reencoded = encodeCatalogSnapshot(decoded)
  assert.deepEqual(decodeCatalogSnapshot(reencoded), decoded)
})

test("shared/teleproxy-quota stays valibot-free and matches shared/teleproxy exports", () => {
  const quotaSrc = readFileSync(new URL("../shared/teleproxy-quota.ts", import.meta.url), "utf8")
  assert.equal(quotaSrc.includes("valibot"), false, "shared/teleproxy-quota.ts must not import valibot")

  for (const name of ["limitingQuota", "quotaStale", "measuredQuota", "hasQuota", "savedResets", "remainingTime", "fallbackReport"] as const) {
    assert.equal(teleproxy[name], teleproxyQuota[name], `shared/teleproxy.ts must re-export ${name} from teleproxy-quota.ts`)
  }

  for (const rel of [
    "components/everyplace/HomeCards.vue",
    "components/everyplace/HomeView.vue",
    "components/everyplace/QuotaForecast.vue",
    "components/everyplace/TeleproxyActivity.vue",
    "components/everyplace/TeleproxyHistory.vue",
    "components/everyplace/TeleproxyLimits.vue",
    "components/everyplace/TeleproxySettings.vue",
    "components/everyplace/TeleproxyView.vue",
    "components/everyplace/UsageQuota.vue",
    "utils/quota-window.ts",
  ]) {
    const src = readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")
    assert.equal(/shared\/teleproxy(?:\.ts)?["']/.test(src), false, `app/${rel} must import from shared/teleproxy-quota, not shared/teleproxy`)
  }
})

test("flow maps fold long quoted descriptions and trim each line", () => {
  const lines = "word \t\n  ".repeat(10_000)
  const fields = skillFields(`---\n{description: "${lines}end"}\n---\n`)
  assert.equal(fields.description, "word ".repeat(10_000) + "end")
})
