import tsParser from "@typescript-eslint/parser"
import glosslint from "glosslint/eslint"
import vueParser from "vue-eslint-parser"
import setupTerms from "./scripts/setup-terms.mjs"

// Oxlint is the linter. ESLint runs only glosslint, which needs a parser that reads Vue templates.
const folders = ["app", "desktop", "server", "shared", "packages/teleproxy/src"]
const sources = folder => `${folder}/**/*.{ts,mts,mjs,js,vue}`

export default [
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.nuxt/**", "**/.output/**", "desktop/bundle/**", "desktop/release/**"] },
  { files: ["**/*.{ts,mts,mjs,js}"], languageOptions: { parser: tsParser } },
  { files: ["**/*.vue"], languageOptions: { parser: vueParser, parserOptions: { parser: tsParser } } },
  ...glosslint({ files: folders.map(sources) }),
  ...glosslint({ corpus: setupTerms, files: [sources("cli/src")] }),
  // Comments describe code, which keeps its names. Flags such as --codex-home are not the term "Codex home".
  { rules: { "glosslint/comment": "off" } },
  { files: [sources("cli/src")], rules: { "glosslint/term": "off" } },
]
