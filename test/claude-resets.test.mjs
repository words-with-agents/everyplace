import assert from "node:assert/strict"
import test from "node:test"
import { claudeResets } from "../cli/src/claude-resets.mjs"
import { mapConcurrent } from "../cli/src/map-concurrent.mjs"
import { projectLabel } from "../cli/src/usage/project-label.mjs"

test("claudeResets returns explicit zero only for eligible=false no_grant with empty grants", () => {
  assert.deepEqual(claudeResets(null), {})
  assert.deepEqual(claudeResets({ eligible: true }), {})
  assert.deepEqual(claudeResets({ eligible: false, ineligible_reason: "paused", grants: [] }), {})
  assert.deepEqual(
    claudeResets({ eligible: false, ineligible_reason: "no_grant", grants: [{ resets_left: 1 }] }),
    {},
  )
  assert.deepEqual(
    claudeResets({ eligible: false, ineligible_reason: "no_grant", grants: [] }),
    { credits: 0, creditExpiries: [] },
  )
})

test("claudeResets filters inactive grants, sorts and caps expiries, and derives creditKind", () => {
  const now = Date.parse("2026-12-22T04:00:00Z")
  const earlier = "2026-12-23T00:00:00Z"
  const later = "2026-12-25T00:00:00Z"

  const active = claudeResets(
    {
      eligible: true,
      grants: [
        { resets_left: 2, ends_at: later, starts_at: "2026-12-20T00:00:00Z", clears: ["seven_day_overage_included"] },
        { resets_left: 1, ends_at: earlier, starts_at: "2026-12-20T00:00:00Z", clears: ["seven_day_overage_included"] },
        { resets_left: 5, paused: true, ends_at: later, clears: ["five_hour"] },
        { resets_left: 0, ends_at: later, clears: ["five_hour"] },
        { resets_left: 4, ends_at: "2026-12-22T04:00:00Z", clears: ["five_hour"] },
        { resets_left: 3, ends_at: later, starts_at: "2026-12-22T05:00:00Z", clears: ["five_hour"] },
      ],
    },
    now,
  )
  assert.deepEqual(active, {
    credits: 3,
    creditExpiries: [Date.parse(earlier), Date.parse(later), Date.parse(later)],
    creditKind: "Fable",
  })

  const weekly = claudeResets(
    { eligible: true, grants: [{ resets_left: 1, ends_at: null, clears: ["seven_day"] }] },
    now,
  )
  assert.deepEqual(weekly, { credits: 1, creditExpiries: [], creditKind: "Weekly" })

  const fiveHour = claudeResets(
    { eligible: true, grants: [{ resets_left: 1, ends_at: later, clears: ["five_hour"] }] },
    now,
  )
  assert.equal(fiveHour.creditKind, "5-hour")

  const mixed = claudeResets(
    {
      eligible: true,
      grants: [
        { resets_left: 1, ends_at: later, clears: ["seven_day"] },
        { resets_left: 1, ends_at: earlier, clears: ["five_hour"] },
      ],
    },
    now,
  )
  assert.equal("creditKind" in mixed, false)
  assert.equal(mixed.credits, 2)

  const capped = claudeResets(
    {
      eligible: true,
      grants: [
        { resets_left: 80, ends_at: later, clears: ["seven_day"] },
        { resets_left: 60, ends_at: earlier, clears: ["seven_day"] },
      ],
    },
    now,
  )
  assert.equal(capped.credits, 140)
  assert.equal(capped.creditExpiries.length, 100)
  assert.deepEqual(capped.creditExpiries.slice(0, 60), Array(60).fill(Date.parse(earlier)))
  assert.deepEqual(capped.creditExpiries.slice(60), Array(40).fill(Date.parse(later)))
})

test("claudeResets rejects malformed grant counts, bad dates, and integer overflow", () => {
  const now = Date.parse("2026-12-22T04:00:00Z")
  assert.deepEqual(claudeResets({ eligible: true, grants: [{ resets_left: -1 }] }, now), {})
  assert.deepEqual(claudeResets({ eligible: true, grants: [{ resets_left: 1.5 }] }, now), {})
  assert.deepEqual(claudeResets({ eligible: true, grants: [{ resets_left: 1, ends_at: "not-a-date" }] }, now), {})
  assert.deepEqual(
    claudeResets(
      {
        eligible: true,
        grants: [
          { resets_left: Number.MAX_SAFE_INTEGER, ends_at: null },
          { resets_left: 1, ends_at: null },
        ],
      },
      now,
    ),
    {},
  )
})

test("projectLabel accepts safe absolute paths and drops relative, invalid, or sensitive basenames", () => {
  assert.equal(projectLabel("/home/maxi/onmax/everyplace"), "everyplace")
  assert.equal(projectLabel("/work/vite-hub_2.0"), "vite-hub_2.0")

  for (const rejected of [
    null,
    undefined,
    123,
    "everyplace",
    "./everyplace",
    "/work/has space",
    "/work/.env",
    "/work/id_rsa",
    "/work/prod.pem",
    "/work/my-secret-repo",
    "/work/token-vault",
    "/work/acc_12345678",
  ]) {
    assert.equal(projectLabel(rejected), undefined, `expected undefined for ${String(rejected)}`)
  }
})

test("mapConcurrent preserves order, caps concurrency, and stops scheduling on failure", async () => {
  assert.deepEqual(await mapConcurrent([], 3, () => { throw new Error("unused") }), [])

  let active = 0
  let maxActive = 0
  const delays = [30, 5, 25, 1, 20, 10]
  const out = await mapConcurrent(delays, 2, async (delay, index) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise(resolve => setTimeout(resolve, delay))
    active -= 1
    return `${index}:${delay}`
  })
  assert.equal(maxActive, 2)
  assert.deepEqual(out, ["0:30", "1:5", "2:25", "3:1", "4:20", "5:10"])

  const started = []
  await assert.rejects(
    mapConcurrent([0, 1, 2, 3, 4], 2, async item => {
      started.push(item)
      if (item === 1) throw new Error("boom")
      await new Promise(resolve => setTimeout(resolve, 10))
      return item
    }),
    /boom/,
  )
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(started, [0, 1])
})
