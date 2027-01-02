/** Drops every trailing character found in `chars`, in one backward pass. */
export function trimEndChars(text: string, chars: string) {
  let end = text.length
  while (end > 0 && chars.includes(text[end - 1]!)) end--
  return text.slice(0, end)
}
