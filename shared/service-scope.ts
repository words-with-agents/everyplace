/** The permission to ask for changes in online services. An assistant only gets the tools for it when the person says so. */
export const ASK_SCOPE = "services:write"

/** What the client asked for, without the permission that the person kept. */
export const readOnlyScope = (asked: string) => asked.split(" ").filter(scope => scope && scope !== ASK_SCOPE).join(" ")
