/** The permission to read what the person allowed in their online services. */
export const READ_SCOPE = "services:read"
/** The permission to ask for changes in online services, which includes reading. An assistant only gets the tools for it when the person says so. */
export const ASK_SCOPE = "services:write"

/** What the client asked for, without the permission that the person kept. */
export const readOnlyScope = (asked: string) => asked.split(" ").filter(scope => scope && scope !== ASK_SCOPE).join(" ")

/** How much of the description of a tool Everyplace keeps. The page of the tool shows all of it. */
export const DESCRIPTION_LENGTH = 200
