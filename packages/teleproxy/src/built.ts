import { existsSync, readFileSync } from "node:fs"

// Packing writes this file beside the code. A source checkout has none.
const file = new URL("./built.json", import.meta.url)

/** When the commit this build came from was made, in milliseconds. */
export const built: number | undefined = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
