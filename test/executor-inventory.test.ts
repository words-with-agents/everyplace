import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewInventory, reviewImport, ImportProfileError } from "../app/utils/executor-import.ts"

const report = {
  profile: "Work",
  apps: [
    { slug: "github", accounts: ["saved", "reconnect"] },
    { slug: "stripe", accounts: ["saved"] },
    { slug: "custom", accounts: [] },
  ],
}

test("all apps and individual account states stay visible without creating import rows", () => {
  const snapshot = reviewInventory(report, "Work", [
    { kind: "connection", name: "GitHub", body: "https://team.example/mcp?connection=scope" },
    { kind: "connection", name: "Payments", body: "https://mcp.stripe.com/" },
  ])
  assert.equal(snapshot.accounts, 3)
  assert.equal(snapshot.attention, 1)
  assert.deepEqual(snapshot.apps.map(a => a.setup), ["Direct server option matches slug", "Saved direct server matches slug", "Choose a server"])
  assert.deepEqual(snapshot.apps.map(a => a.accounts), report.apps.map(a => a.accounts))
  assert.doesNotMatch(JSON.stringify(snapshot), /https:|scope|"body"/)
  assert.throws(() => reviewImport(report, "", "Work"))
})

test("reports name one exact workspace, and never accept extra data or unknown account values", () => {
  for (const profile of ["Personal", "work"]) assert.throws(() => reviewInventory(report, profile, []), ImportProfileError)
  const app = report.apps[0]!
  for (const invalid of [
    {}, { ...report, profile: "" }, { ...report, email: "private@example.test" },
    ...[[app, app], Array(201).fill(app), [{ ...app, id: "acc_private" }], [{ ...app, url: "https://private.test" }],
      [{ ...app, slug: "someone@example.test" }], [{ ...app, accounts: ["token"] }], [{ ...app, accounts: [{ id: "acc_1" }] }],
    ].map(apps => ({ ...report, apps })),
  ]) assert.throws(() => reviewInventory(invalid, "Work", []))
})

test("an explicit empty account snapshot can replace the inventory in its own workspace", () => {
  const empty = { profile: "Work", apps: [] }
  const items = [{ kind: "connection", name: "GitHub", body: "https://api.githubcopilot.com/mcp/" }]
  assert.deepEqual(reviewInventory(empty, "Work", items), { apps: [], accounts: 0, attention: 0 })
  assert.throws(() => reviewInventory(empty, "Personal", items), ImportProfileError)
  assert.throws(() => reviewInventory([], "Work", items))
})

test("every reported sign-in problem contributes to the attention count, including stale health checks", () => {
  const states = ["saved", "reconnect", "unavailable", "credentials_rejected", "forbidden", "upstream_unavailable", "check_failed"]
  const input = { profile: "Work", apps: [{ slug: "custom", accounts: states }] }
  assert.equal(reviewInventory(input, "Work", []).attention, 6)
})
