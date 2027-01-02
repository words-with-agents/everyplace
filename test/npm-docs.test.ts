import { strict as assert } from "node:assert"
import { test } from "node:test"
import { disagreements, npmReferences } from "../scripts/check-npm-docs.mjs"

const npm = (versions: Record<string, string>) => (spec: string) => versions[spec]

test("finds the commands that fetch everyplace from npm", () => {
  const text = [
    "run `npx --yes everyplace pair` and `npx -y everyplace@latest sync`",
    "npm install everyplace@^0.3.1",
    "npm i -g everyplace",
    "pnpm dlx everyplace usage",
    "npx everyplace@latest pair",
  ].join("\n")
  assert.deepEqual(npmReferences(text), [
    { line: 1, spec: "everyplace" },
    { line: 1, spec: "everyplace@latest" },
    { line: 2, spec: "everyplace@^0.3.1" },
    { line: 3, spec: "everyplace" },
    { line: 4, spec: "everyplace" },
    { line: 5, spec: "everyplace@latest" },
  ])
})

test("leaves the site archive and an installed copy alone", () => {
  const text = [
    "npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace sync --watch",
    "npm install https://everyplace.dev/everyplace.tgz",
    "npx everyplace org --help",
    "npm install everyplace-connect",
  ].join("\n")
  assert.deepEqual(npmReferences(text), [])
})

test("fails when npm serves an older version than the docs describe", () => {
  const files = { "docs/reference.md": "intro\nrun `npx --yes everyplace pair`" }
  assert.deepEqual(
    disagreements({ files, version: "0.3.1", released: true, resolve: npm({ everyplace: "0.1.0" }) }),
    ["docs/reference.md:2 sends readers to npm, which serves 0.1.0. This is 0.3.1."],
  )
  assert.deepEqual(disagreements({ files, version: "0.3.1", released: true, resolve: npm({ everyplace: "0.3.1" }) }), [])
  assert.deepEqual(
    disagreements({ files: { "README.md": "npx everyplace@latest pair" }, version: "0.3.1", released: true, resolve: npm({ "everyplace@latest": "0.1.0" }) }),
    ["README.md:1 sends readers to npm, which serves 0.1.0. This is 0.3.1."],
  )
})

test("fails when the docs name a version npm does not have", () => {
  const files = { "cli/README.md": "npm install everyplace@^0.3.1" }
  assert.deepEqual(
    disagreements({ files, version: "0.3.1", released: true, resolve: npm({ everyplace: "0.1.0" }) }),
    ["cli/README.md:1 names everyplace@^0.3.1, and npm has no such version."],
  )
})

test("lets a release that has no tag yet describe itself", () => {
  const files = { "cli/README.md": "npm install everyplace@^0.4.0\nnpx --yes everyplace pair" }
  assert.deepEqual(disagreements({ files, version: "0.4.0", released: false, resolve: npm({ everyplace: "0.3.1" }) }), [])
})
