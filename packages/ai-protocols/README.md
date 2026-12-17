# ai-protocols

Connect a client built for one model API to another. For example, a proxy can take an OpenAI Responses request, send it to Anthropic Messages and translate the reply back to Responses.

`ai-protocols` translates requests, replies, streaming events and tool calls between **Anthropic Messages**, **OpenAI Responses**, **Gemini GenerateContent** and **Pi**. The TypeScript package has no runtime dependencies. Your app chooses the model, sends the HTTP requests and runs the tools.

## Try it without an API key

From the repository root, use Node.js 24 and pnpm 11. This example converts a Responses request into a Messages request and prints it without contacting either provider.

```sh
pnpm install --frozen-lockfile
pnpm --filter ai-protocols build
cd packages/ai-protocols
node --input-type=module <<'JS'
import { translateRequest } from "ai-protocols/translate"

const request = translateRequest("responses", "messages", {
  model: "claude-sonnet-4-5",
  input: "What is a solar eclipse?",
  max_output_tokens: 256,
})
console.log(JSON.stringify(request, null, 2))
JS
```

The model name passes through unchanged. The translator turns `input` into a user message and maps the token limit to `max_tokens`.

```json
{
  "model": "claude-sonnet-4-5",
  "max_tokens": 256,
  "messages": [
    { "role": "user", "content": [{ "type": "text", "text": "What is a solar eclipse?" }] }
  ]
}
```

## Use it in your app

Import these functions from `ai-protocols/translate`. Pass the source format first and the destination second. Reverse them on the way back to the client.

| What you have | What to call |
| --- | --- |
| A request from the client | [`translateRequest("responses", "messages", request)`](#translate) |
| A complete reply from the provider | [`translateResponse("messages", "responses", reply)`](#translate) |
| An async iterable of parsed events | [`translateStream("messages", "responses", events)`](#streams) |

Inside Everyplace, add `"ai-protocols": "workspace:*"` to your package dependencies. For another project, run `pnpm --filter ai-protocols pack` at the repository root, then run `pnpm add /path/to/ai-protocols-0.0.0.tgz` in your app using the path it prints.

## Supported formats

| Protocol | Request | Reply | Stream |
| --- | --- | --- | --- |
| `messages` | Anthropic Messages | Message or error | Named SSE events |
| `responses` | OpenAI Responses | Response | Named SSE events |
| `gemini` | Google GenerateContent | GenerateContentResponse or error | JSON data from `streamGenerateContent?alt=sse` |
| `pi` | Pi context and optional request settings | AssistantMessage | Async iterable of AssistantMessageEvent |

All four formats can be sources and destinations. The 12 cross-format routes use Messages blocks internally, so each route supports the features both adapters can express. The four same-format routes return the input object or iterable by reference.

### Gemini and Pi

Pi here means the in-memory API of [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) 1.10. A Pi request accepts a `Context` with optional `model`, `maxTokens` and `temperature` alongside it. When calling Pi, pass the model and stream settings separately from the context. `ai-protocols/pi` exports the TypeScript shapes. Pi events go directly to `translateStream`.

```ts
import { translateRequest, translateStream } from "ai-protocols/translate"
import { readGeminiStream } from "ai-protocols/gemini"
import type { PiRequest } from "ai-protocols/pi"

const key = process.env.GEMINI_API_KEY
if (!key) throw new Error("Set GEMINI_API_KEY")
const signal = AbortSignal.timeout(60_000)
const request: PiRequest = {
  model: "gemini-2.5-flash",
  messages: [{ role: "user", content: "What is a solar eclipse?", timestamp: Date.now() }],
}
const { model, ...body } = translateRequest("pi", "gemini", request)
const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`
const res = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", "x-goog-api-key": key },
  body: JSON.stringify(body),
  signal,
})
if (!res.ok || !res.body) throw new Error(`Gemini returned HTTP ${res.status}`)
const chunks = readGeminiStream(res.body, { signal })
for await (const event of translateStream("gemini", "pi", chunks, { model })) {
  if (event.type === "text_delta") process.stdout.write(event.delta)
  if (event.type === "error") throw new Error(event.error.errorMessage)
}
```

The Gemini adapter accepts a model from the URL via `options.model` and strips the `models/` prefix from a body model. For outgoing REST requests put the model in the URL as above. `writeGeminiStream` serializes decoded chunks. The reader accepts trailing usage after the finish reason. Gemini function calls need complete JSON arguments, so the translator buffers argument deltas until the tool block ends.

Pi assistant messages include the source API and provider. Use `{ pi: { api, provider } }` to override the defaults. Pi's `partial` object changes as events arrive. Clone it to retain a snapshot. The adapter reports token counts and fills unknown costs with zero. It folds system updates into the leading prompt and tool list in transcript order.

### Limits

- Gemini translation handles a single candidate, text output, inline images in prompts and function tools. Requests for multiple candidates, nonempty `safetySettings`, cached content, hosted tools and non-text output throw. Explicitly hiding enabled thoughts also throws. A blocked prompt maps to a refusal.
- For Gemini calls without IDs, results match by name in call order. The Pi adapter preserves a tool call’s original `thoughtSignature` when replaying it to Gemini. Gemini may reject function calls missing the original thought signature. The library never creates signatures.
- Pi translation rejects deferred replies, forced tool choice, URL images and documents. Pi may mark invalid tool arguments with `argumentsError`. Check this field before executing a call. Translation back to Messages rejects these calls.
- Supply the destination model when the source omits it and Messages or Responses needs it. Only a Messages destination requires a token limit. A cross-format conversion can drop provider-specific settings. Use `onDropped` to audit the fields your application relies on.

## Translate

Each function takes the protocol the payload is written in, then the protocol you want.

```ts
import { translateRequest, translateResponse } from "ai-protocols/translate"

const key = process.env.OPENAI_API_KEY
if (!key) throw new Error("Set OPENAI_API_KEY")

// A Messages client talking to a Responses upstream
const upstreamBody = translateRequest("messages", "responses", {
  model: "gpt-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Hello" }],
})

const response = await fetch("https://api.openai.com/v1/responses", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify(upstreamBody),
})
if (!response.ok) throw new Error(`Responses returned HTTP ${response.status}`)
const reply = await response.json()

const message = translateResponse("responses", "messages", reply)
if (message.type === "error") throw new Error(message.error.message)
console.log(message.content)
```

When `from` and `to` are the same protocol, the payload comes back unchanged, unknown fields and events included.

Tool calls survive the round trip. A Messages `tool_use` block becomes a Responses `function_call` item, a `tool_result` becomes a `function_call_output`, and each call keeps its id so the result still matches it on the next turn. Send the whole history on every turn, including a result for each tool the client executed. The caller runs the tools and supplies the model name and credentials.

### Token limits

Messages requires `max_tokens`, and Responses makes `max_output_tokens` optional. Translating a Responses request without one to Messages needs a default.

```ts
translateRequest("responses", "messages", body, { maxTokens: 4096 })
```

### Fields with no equivalent

Pass `onDropped` to log omitted fields by path. For example, Responses has no equivalent for the `is_error` flag on a Messages tool result. The translator keeps the output and reports the missing flag.

Features that require server state or change the meaning of the conversation throw `UnsupportedFeatureError`. Its `path` identifies the field. Examples include `previous_response_id`, built-in server tools, nonempty `stop_sequences` sent to Responses and Responses system instructions after a user turn.

Responses reasoning effort maps to [adaptive thinking](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking) and `output_config.effort`. The translator maps `minimal` to `low`. In the opposite direction, both `xhigh` and `max` become `xhigh`. For older destinations that require a fixed budget, pass `{ messagesThinking: "manual" }`. Manual budgets are approximate.

When reasoning is requested, the translator rejects forced tool choice, `temperature` and `top_p`. Forcing a tool can skip thinking, and supported sampling controls vary by model. The caller must check the destination model's capabilities.

Only replay opaque reasoning data with the provider that issued it. The library cannot verify signatures. It reports unsigned thinking blocks dropped from a request through `onDropped`.

```ts
translateRequest("messages", "responses", body, {
  onDropped: (path) => console.warn(`dropped ${path}`),
})
```

## Streams

`translateStream` works on parsed events. The `ai-protocols/messages` and `ai-protocols/responses` entry points read and write the `text/event-stream` bodies both APIs use.

```ts
import { readResponsesStream } from "ai-protocols/responses"
import { writeMessagesStream } from "ai-protocols/messages"
import { translateStream } from "ai-protocols/translate"

// Pass the streaming HTTP response and the client request's abort signal.
function streamToClient(upstream: Response, signal: AbortSignal) {
  if (!upstream.ok || !upstream.body) throw new Error(`Responses returned HTTP ${upstream.status}`)
  const events = translateStream("responses", "messages", readResponsesStream(upstream.body, { signal }))
  return new Response(writeMessagesStream(events), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  })
}
```

The reader decodes UTF-8 across chunk boundaries and accepts `\n`, `\r\n` and `\r` line endings, multiline `data:` fields and a leading byte order mark. It skips comments such as `: keep-alive` and a trailing `data: [DONE]`, and keeps Messages `ping` events.

It stops and cancels the body when `signal` aborts, or when you stop iterating. It throws `TruncatedStreamError` when the body ends inside an event, or before the protocol's final event (`message_stop`, `response.completed`, `response.failed`, `response.incomplete` or `error`). Pass `requireTerminal: false` to accept streams without one.

If you only need the final reply, pass `prefilter: (_data, event) => event !== "response.output_text.delta"` to `readResponsesStream` to skip parsing named text deltas. The filter receives the joined `data` string and the optional SSE event name before JSON parsing. Return `false` to skip a frame. Let terminal events through, including errors, or the reader will report a truncated stream. Some servers omit the event name.

Each stream entry point exports `DecodeOptions`, `EventStreamSource` and `TruncatedStreamError`. When translating between protocols, a truncated stream produces a terminal failure in the destination format. Other transport errors and cancellation propagate to the caller. A complete reply with malformed function arguments throws `UnsupportedFeatureError`. For streaming replies, assemble the argument deltas and validate the resulting JSON before running a tool.

Pass the client’s abort signal to both `fetch` and the reader to interrupt a pending upstream read.

## Types

`ai-protocols/messages` exports `MessagesRequest`, `MessagesResponse`, `MessagesStreamEvent` and their content blocks. A failed Responses reply translates to `MessagesError`. Check `reply.type === "error"` before reading the content. `ai-protocols/responses` exports `ResponsesRequest`, `ResponsesResponse`, `ResponsesStreamEvent` and their items. With literal protocol names, the translate functions return the matching type.

```ts
const body = translateRequest("messages", "responses", request) // ResponsesRequest
```

## Development

From the repository root, run `pnpm --filter ai-protocols lint`, `pnpm --filter ai-protocols typecheck` and `pnpm --filter ai-protocols test`. Run `pnpm --filter ai-protocols test:package` to install the archive offline in an empty project, check its public types and replay the [two-turn tool calls](test/integration.test.ts) and [four-format test matrix](test/matrix.test.ts).

## Credits

Selected translation cases and tests come from [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/tree/60c4f9a7395c20c140d244740a766158137efbae/internal/translator), under the MIT License. See [NOTICE](./NOTICE).

## License

MIT
