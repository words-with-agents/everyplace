# everyplace-connect

Wake an agent on its owner's computer from a web app. The app records an event, the computer reads it from the app's feed, wakes the session the event names and reports back. Events carry ids only, never what someone wrote.

- `everyplace-connect/protocol`: event kinds, ack and notice statuses, deadlines, header names and valibot schemas for the feed, an ack and a goodbye.
- `everyplace-connect/app`: the app half. `createConnectApp({ store, authenticate, channel })` answers the feed, ack and goodbye requests with web-standard `Request` and `Response`, so it runs on Cloudflare Workers and Node.

## The app half

```ts
import { createConnectApp, memoryStore } from "everyplace-connect/app"

const connect = createConnectApp({
  store: memoryStore(),
  // The owner a request is signed in as, or the Response to answer with. `context` is what the route passed.
  authenticate: async (request, context) => ownerOf(request, context) ?? new Response(null, { status: 401 }),
})

// GET /api/agent/feed, POST /api/agent/feed/ack, POST /api/agent/feed/bye
export const routes = { feed: connect.feed, ack: connect.ack, bye: connect.bye }

const { id } = (await connect.add({ owner, kind: "comment", dropId, version, messageId, session }))!
```

`add` makes the event's id unless you pass one, and returns null when nothing was added, such as for an id or a message that already has an event.

A feed read waits up to 50 seconds for an event. With a `channel` (`notify`, `connections`, `room`, `close`), each new event pushes `{ type: "feed", id }` to the owner's open sockets, every feed answer names the room from `room(owner)` in the `agent-feed-room` header, and a read from an owner with an open socket no longer checks the store while it waits. `connections(owner)` is a count, as ViteHub Realtime's `room.connections()` gives it.

Each event ends in a reply or a visible failure. Run `sweep(Date.now())` on a schedule: an event still `sent` 10 minutes after it was made becomes `failed`, and a woken turn that never reported `ended` within 2 hours becomes `ended`.

A machine that may start sessions sends the names of up to 30 projects with each read (`project` for single names and `repo` for `owner/repo`, both repeatable), taken from its host's `projects()`. The store keeps them with the listener, and `projects(owner)` answers the names of every machine still listening, without duplicates, so a start form can offer them. A machine keeps its listener by reading at least once a minute, also while its socket is open, since the app forgets a listener 90 seconds after its last read. A name is one word or `owner/repo`, never a path: the machine drops a name with a leading, doubled or second slash, a `.` or `..` part, a backslash, `~`, `:` or a control character, and the app rejects invalid reads with a 400. Older apps ignore `repo`. When older machines send previously allowed names such as `site:dev` or `..`, the app hides those names and still delivers events.

`memoryStore()` is the reference for a database store: each `ConnectStore` method maps to one SQL statement.
When claiming notices, match each id to its `expectedClaims` value (null for no claim) and check `notDeclinedBy` against `declined` in the update itself. A listener can return a notice between selection and claim.
On a retry, keep the previous holder alongside the current claim. Keep it across release until it declines or another retry replaces it. If that retry displaces a previous holder, remember any decline from that listener until the claim changes or is released. Apply it only on rollback to that predecessor (`restorePrevious`).
Apply `declineBy` atomically. Release the current holder and apply `cancelSupersededAt` in the same update. Add the previous holder to `declined` once if it declines without releasing the replacement, and ignore other listeners. Return only released notices, including an already released notice when its previous holder newly declines.
When `restoreAt` rolls back a retry, a holder in `declined` cannot regain the claim. Clear the claim and apply the same superseded decision check as for a first release in that update.
