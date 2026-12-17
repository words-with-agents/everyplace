// Plain names for the whatfrees sources a computer reports as categories.
const names: Record<string, string> = {
  "agent-versions": "Old agent versions",
  "android-avd": "Android emulators",
  "android-sdk": "Android SDK packages",
  "build-output": "Build output and node_modules",
  "codex-sessions": "Codex sessions",
  "emscripten-cache": "Emscripten cache",
  "fleetjobs-mirrors": "Fleetjobs copies",
  "lm-studio": "LM Studio models",
  "pnpm-store": "pnpm store",
  "xcode-derived-data": "Xcode derived data",
  "xcode-simulators": "Xcode simulators",
  bun: "Bun cache",
  cargo: "Cargo cache",
  ccache: "ccache",
  docker: "Docker",
  go: "Go cache",
  gradle: "Gradle cache",
  homebrew: "Homebrew cache",
  huggingface: "Hugging Face models",
  jetbrains: "JetBrains caches",
  maven: "Maven cache",
  npm: "npm cache",
  ollama: "Ollama models",
  pip: "pip cache",
  playwright: "Playwright browsers",
  puppeteer: "Puppeteer browsers",
  sccache: "sccache",
  swap: "Swap files",
  tmp: "Temporary files",
  uv: "uv cache",
  worktrees: "Worktrees",
  yarn: "Yarn cache",
}

export function diskCategoryLabel(source: string) {
  const words = source.replaceAll("-", " ")
  return names[source] ?? words.charAt(0).toUpperCase() + words.slice(1)
}
