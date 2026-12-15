import geistLatin from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url"

export function prioritizeText(head: ReturnType<typeof injectHead>) {
  head.push({
    link: [{ rel: "preload", as: "font", type: "font/woff2", href: geistLatin, crossorigin: "" }],
  })
  // Module preloads compete with the stylesheet and font before the first paint.
  head.hooks?.hook("tags:afterResolve", ({ tags }) => {
    for (const tag of tags) if (tag.tag === "link" && tag.props.rel === "modulepreload") tag.props.fetchpriority = "low"
  })
}
