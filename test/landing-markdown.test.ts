import assert from "node:assert/strict"
import { test } from "node:test"
import { H3 } from "h3"
import landing from "../server/middleware/landing.ts"
import { objects, page, questions, repeats, skills, ways } from "../app/components/landing/copy.ts"

const app = new H3().use(landing).all("/**", () => "app")
const origin = "https://everyplace.example"
const request = (path: string, accept = "*/*", method = "GET") => app.request(origin + path, { method, headers: { accept } })

test("the public Markdown and llms.txt give the same account setup instructions without signing in", async () => {
  const markdown = await request("/index.md")
  const body = await markdown.text()
  assert.match(markdown.headers.get("content-type")!, /^text\/markdown/)
  for (const [path, accept] of [
    ["/", "text/markdown, text/html, */*"], ["/landing", "text/markdown"], ["/landing/", "text/markdown"],
    ["/?format=md", "text/html"], ["/landing.md", "*/*"], ["/llms.txt", "*/*"],
  ] as const) {
    const response = await request(path, accept)
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type")!, path === "/llms.txt" ? /^text\/plain/ : /^text\/markdown/)
    assert.equal(await response.text(), body, path)
  }
  for (const path of ["/index.md", "/dashboard", "/connections", "/mcp", "/skills/new", "/computers", "/docs#connect-an-agent"])
    assert.ok(body.includes(origin + path), path)
  for (const step of ["Personal", "Skip for now", "list_workspaces", "list_connections", "search_services", "Read only", "OAuth", "without MCP", "read-only request", "All authorised agents share the same profile access", "that client manages your sign-in", "hosted service credentials encrypted on its servers"])
    assert.ok(body.includes(step), step)
  for (const step of ["Add connection (+)", "expand the library section", "**Connect** or **Allow access**"]) assert.ok(body.includes(step), step)
  assert.ok(body.indexOf("/dashboard") < body.indexOf("/skills/new"))
  const head = await request("/", "text/markdown", "HEAD")
  assert.equal(head.headers.get("content-type"), markdown.headers.get("content-type"))
  assert.equal(await head.text(), "")
})

test("Markdown includes the examples behind the interactive controls and every FAQ", async () => {
  const body = await (await request("/index.md")).text()
  for (const text of [
    ...Object.values(page).flat(),
    ...objects.flatMap(item => [item.name, item.line]),
    ...repeats.flatMap(item => [item.when, item.text]),
    ...skills.flatMap(skill => [skill.tab, skill.task, skill.when, skill.ask, ...skill.steps, ...skill.reply.flatMap(part => part.lines ?? [part.text!])]),
    ...ways.flatMap(way => [way.name, way.line, way.best]),
    ...questions.flat(),
  ]) assert.ok(body.includes(text), text)
})

test("browser requests advertise Markdown and app links, APIs and writes pass through", async () => {
  for (const accept of ["*/*", "text/html, text/markdown", "text/markdown;q=0, */*"]) {
    const html = await request("/", accept)
    assert.equal(await html.text(), "app")
    assert.match(html.headers.get("vary")!, /Accept/)
    assert.match(html.headers.get("link")!, /<\/index.md>; rel="alternate"; type="text\/markdown"/)
  }
  for (const path of ["/?view=skills", "/?pair=1", "/?account=1", "/?workspace=private&format=md", "/dashboard", "/oauth", "/api/session", "/mcp", "/docs", "/connections.md"]) {
    const response = await request(path, "text/markdown")
    assert.equal(await response.text(), "app", path)
    assert.equal(response.headers.get("link"), null)
  }
  assert.equal(await (await request("/", "text/markdown", "POST")).text(), "app")
})
