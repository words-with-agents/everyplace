// Reads through the gateway are scripts. Each path is a quoted string, which is how a script names the reads it may make.
type Read = { path: string; input?: unknown }
type Reply = { result: { content: { text: string }[] } }

const read = ({ path, input = {} }: Read) => `await call(${JSON.stringify(path)}, ${JSON.stringify(input)})`

/** The arguments for `execute` with a script that makes one read and returns its result. */
export const one = (path: string, input?: unknown, endpoint?: string) =>
  ({ code: `return ${read({ path, input })}`, ...endpoint !== undefined && { endpoints: { [path]: endpoint } } })

/** A script that makes the reads in order and returns their results. */
export const many = (calls: Read[], endpoints?: Record<string, string>) =>
  ({ code: `const results = []\n${calls.map(call => `results.push(${read(call)})`).join("\n")}\nreturn results`, ...endpoints && { endpoints } })

/** The JSON a reply carries: a script's returned value, or a search list. */
export const value = (reply: Reply["result"]) => JSON.parse(reply.content[0]!.text)

/** A tool's search entry, with its input schema. */
export const schema = (search: Reply, path: string) =>
  value(search.result).find((entry: { path: string }) => entry.path === path)
