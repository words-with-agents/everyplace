import { defineConfig } from "vite"
import vue from "@vitejs/plugin-vue"

export default defineConfig(({ isSsrBuild }) => ({
  base: "./",
  plugins: [vue()],
  tsconfig: import.meta.dirname + "/tsconfig.json",
  resolve: { dedupe: ["valibot"] },
  ssr: { noExternal: ["valibot"] },
  build: isSsrBuild ? {
    outDir: "bundle",
    rolldownOptions: { external: ["electron"], output: { entryFileNames: "main.mjs" } },
  } : {},
}))
