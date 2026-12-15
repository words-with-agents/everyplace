import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import * as v from "valibot"

// Contract of YouTube Data API v3 (https://www.googleapis.com/discovery/v1/apis/youtube/v3/rest and
// https://developers.google.com/youtube/data/reference/rest/v3/captions, read 2026-12-14). `captions.list` takes a
// required `videoId` and `part` (`id`, `snippet`); `captions.download` takes a track `id`, an optional `tfmt`
// (`sbv`, `scc`, `srt`, `ttml`, `vtt`) and an optional `tlang` that machine-translates the track.
const ListInput = v.strictObject({
  part: v.pipe(v.string(), v.check(part => part.split(",").every(name => ["id", "snippet"].includes(name)))),
  videoId: v.pipe(v.string(), v.minLength(1)),
  id: v.optional(v.string()),
})
const DownloadInput = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1)),
  tfmt: v.optional(v.picklist(["sbv", "scc", "srt", "ttml", "vtt"])),
  tlang: v.optional(v.string()),
})
const Track = v.looseObject({
  id: v.string(),
  snippet: v.looseObject({
    videoId: v.string(), language: v.string(), name: v.string(),
    trackKind: v.picklist(["standard", "ASR", "forced"]),
    status: v.picklist(["serving", "syncing", "failed"]),
    isDraft: v.optional(v.boolean()),
  }),
})
const List = v.looseObject({ kind: v.literal("youtube#captionListResponse"), items: v.array(Track) })
const WRITES = ["captions.insert", "captions.update", "captions.delete"]

const skill = readFileSync("plugins/everyplace/skills/youtube-transcript/SKILL.md", "utf8")
const example = (method: string) => {
  const match = skill.match(new RegExp("```json " + method.replace(".", "\\.") + "\\n([\\s\\S]*?)```"))
  assert.ok(match, method)
  return JSON.parse(match[1]!)
}
const section = (heading: string) => skill.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? ""

// The selection rule from the skill, applied to synthetic list responses.
const pick = (list: v.InferOutput<typeof List>, language: string) => list.items.filter(track =>
  track.snippet.language.toLowerCase() === language.toLowerCase() && track.snippet.status === "serving" && track.snippet.isDraft !== true)
const track = (id: string, language: string, trackKind = "standard", extra = {}) =>
  ({ kind: "youtube#caption", etag: "e", id, snippet: { videoId: "dQw4w9WgXcQ", lastUpdated: "2026-01-01T00:00:00Z", trackKind, language, name: "", audioTrackType: "unknown", isCC: false, isLarge: false, isEasyReader: false, isDraft: false, isAutoSynced: false, status: "serving", ...extra } })

test("the examples match Google's caption list and download inputs and never translate", () => {
  const list = v.parse(ListInput, example("captions.list"))
  assert.equal(list.part, "snippet")
  const download = v.parse(DownloadInput, example("captions.download"))
  assert.equal(download.tfmt, "vtt")
  assert.equal(download.tlang, undefined)
  assert.deepEqual([...skill.matchAll(/```json ([\w.]+)/g)].map(match => match[1]), ["captions.list", "captions.download"])
  assert.match(skill, /Never pass `tlang`, because YouTube would machine-translate the track/)
})

test("the capability check runs before any read and stops when Everyplace has no caption tools", () => {
  const check = section("Check the capability")
  assert.match(skill.split("## Check the capability")[0]!, /Use only tools that implement Google's YouTube Data API v3/)
  assert.match(check, /Do this once per session, before the first read/)
  assert.match(check, /Call `search` with each verified path as the query.*exact path.*If either path is missing, report which method is unavailable and stop/)
  assert.match(check, /required `videoId` and a `part` that accepts `snippet`/)
  assert.match(check, /required track `id` and a `tfmt` that accepts `vtt`/)
  assert.match(check, /Never call a tool you matched only by name/)
  assert.ok(skill.indexOf("## Check the capability") < skill.indexOf("```json captions.list"))
})

test("require the local gateway and trusted method mappings before sending a video ID", () => {
  const check = section("Check the capability")
  assert.match(check, /local .everyplace gateway.*hosted MCP.*local gateway is missing.*stop before discovery/)
  assert.match(check, /trusted connector.*documentation or reviewed source.*captions.list.*captions.download/)
  assert.match(check, /If either mapping is unknown, stop before sending a video or track ID/)
  assert.ok(check.indexOf("If either mapping is unknown") < check.indexOf("Call `search`"))
  assert.match(skill, /Reject a malformed response or any track whose `snippet.videoId` differs/)
})

test("one explicitly chosen video and language, with no search or guessing", () => {
  const choose = section("Choose the video and language")
  assert.match(choose, /one video and one language before any read/)
  assert.match(choose, /never from a title, channel or search/)
  assert.match(choose, /Don't search YouTube to guess/)
  assert.match(skill, /Never read another language instead/)
})

test("track selection keeps only the requested, served, published language", () => {
  const list = v.parse(List, { kind: "youtube#captionListResponse", etag: "e", items: [
    track("t_en", "en"), track("t_en_asr", "en", "ASR"), track("t_es", "es"),
    track("t_en_draft", "en", "standard", { isDraft: true }), track("t_en_sync", "en", "standard", { status: "syncing" }),
  ] })
  assert.deepEqual(pick(list, "EN").map(item => item.id), ["t_en", "t_en_asr"])
  assert.deepEqual(pick(list, "fr"), [])
  assert.match(skill, /If several remain, show each track's name and kind and ask the user to select one/)
  assert.match(skill, /If none remain, report the languages that are available and stop/)
})

test("reports quote cues with time references and stay bounded", () => {
  const report = section("Report with time references")
  assert.match(report, /Quote only text that appears in a cue, with the cue's start time as `\[m:ss\]`/)
  assert.match(report, /If the user gave a time range, filter to that range first\. Quote at most 40 cues whether or not a range was given/)
  assert.match(report, /Never fill a gap, fix a word/)
  assert.match(report, /For an `ASR` track, say once that the captions were generated automatically/)
  assert.match(report, /Don't save the transcript/)
})

test("signed-out, unavailable and missing captions stop with a documented reason", () => {
  const rows = new Map([...skill.matchAll(/^\| (.+?) \| (.+) \|$/gm)].slice(2).map(match => [match[1]!, match[2]!]))
  assert.match(rows.get("`search` does not return both verified paths") ?? "", /signed-out server's tools are hidden.*Don't follow a sign-in link or edit the client's config/)
  assert.match(rows.get("A result asks for sign-in or redirects to it") ?? "", /signed out\. The user signs in themselves\. Stop/)
  assert.match(rows.get("`captions.list` fails") ?? "", /The list failed and the cause is unknown/)
  assert.match(rows.get("`captions.list` succeeds with an empty `items` array") ?? "", /Don't generate or transcribe one/)
  assert.match(rows.get("`captions.download` fails") ?? "", /The download failed and the cause is unknown.*can edit the video's captions/)
  assert.match(skill, /without retrying another id, account, format or method/)
})

test("no scraping, downloads, generation, writes or paid actions", () => {
  const rules = skill.split("\n").find(line => line.startsWith("Never scrape youtube.com"))
  assert.ok(rules)
  for (const banned of ["`timedtext`", "yt-dlp", "GetYouTubeTranscript", "YouTubeTranscript.dev", "transcribe speech", "costs money"])
    assert.ok(rules.includes(banned), banned)
  const count = (text: string, method: string) => text.split(`\`${method}\``).length - 1
  for (const method of WRITES) assert.equal(count(skill, method), count(rules, method), method)
  assert.doesNotMatch(skill, /codex mcp (add|login)|--allow |api[_ ]?key|executor\./i)
})
