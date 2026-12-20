import * as v from "valibot"

/** An account folder name in the Everyplace account pool. `auto` is the default mode, so it is never an account. */
export const accountAlias = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_-]{0,47}$/), v.check(alias => alias !== "auto"))

/** The account each provider uses on one computer. A provider that is missing uses Auto. */
export const AccountSelection = v.strictObject({
  claude: v.optional(accountAlias),
  codex: v.optional(accountAlias),
})
export type AccountSelection = v.InferOutput<typeof AccountSelection>
