// An id ends up in T3's arguments, so it must not read as an option.
const valid = id => id && !id.startsWith("-") && id.isWellFormed() && !/\p{Cc}/u.test(id)

/** A plain t3: id is literal. Decode each segment of a v2 link exactly once. */
export function parseThread(id) {
  if (id.startsWith("t3:")) return valid(id.slice(3)) ? { threadId: id.slice(3) } : null
  const match = /^t3-thread:\/\/v2\/([^/?#]+)\/([^?#]+)$/.exec(id)
  if (!match) return null
  try {
    const environmentId = decodeURIComponent(match[1])
    const threadId = decodeURIComponent(match[2])
    if (valid(environmentId) && valid(threadId)) return { environmentId, threadId }
  } catch {
    return null
  }
  return null
}

export function threadLink({ environmentId, threadId }) {
  if (!valid(threadId)) throw new TypeError("Missing or invalid T3 thread id.")
  if (environmentId === undefined) return `t3:${threadId}`
  if (!valid(environmentId)) throw new TypeError("Invalid T3 environment id.")
  return `t3-thread://v2/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`
}
