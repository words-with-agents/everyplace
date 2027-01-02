import { readFile } from "node:fs/promises"
import { createHtmlRenderer } from "@comark/html"

export interface GuideSection {
  title: string
  id: string
  html: string
}

export const GUIDE_HTML_QUERY = "?guide-html"
const GUIDE_HTML_ID = /\?guide-html$/

const renderMarkdown = createHtmlRenderer()

export async function renderGuideSections(markdown: string): Promise<GuideSection[]> {
  const blocks = markdown.trim().split(/^## /m).filter(Boolean)
  return await Promise.all(blocks.map(async (section) => {
    const [rawTitle = "", ...body] = section.split("\n")
    const title = rawTitle.trim()
    const html = await renderMarkdown(body.join("\n").trim())
    return {
      title,
      id: title.toLowerCase().replaceAll(" ", "-"),
      html,
    }
  }))
}

export function guidePrerenderPlugin() {
  return {
    name: "everyplace-guide-prerender",
    load: {
      filter: { id: GUIDE_HTML_ID },
      async handler(this: { addWatchFile(id: string): void }, id: string) {
        if (!id.endsWith(GUIDE_HTML_QUERY)) return null
        const filePath = id.slice(0, -GUIDE_HTML_QUERY.length)
        this.addWatchFile(filePath)
        const markdown = await readFile(filePath, "utf8")
        const sections = await renderGuideSections(markdown)
        return `export default ${JSON.stringify(sections)}\n`
      },
    },
  }
}
