import { defineConfig } from "vite"
import vue from "@vitejs/plugin-vue"
import brands from "@iconify-json/simple-icons/icons.json" with { type: "json" }

const { openai, claude, anthropic, google } = brands.icons

export default defineConfig(({ isSsrBuild }) => ({
  base: "./",
  plugins: [vue()],
  tsconfig: import.meta.dirname + "/tsconfig.json",
  define: {
    __BRANDS__: JSON.stringify({
      codex: openai.body, claude: claude.body, anthropic: anthropic.body, antigravity: google.body,
    }),
  },
  resolve: { dedupe: ["valibot"] },
  ssr: { noExternal: ["valibot"] },
  build: isSsrBuild ? {
    outDir: "bundle",
    rolldownOptions: { external: ["electron"], output: { entryFileNames: "main.mjs" } },
  } : {},
}))
