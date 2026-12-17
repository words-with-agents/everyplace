import { execFileSync } from "node:child_process"
import { accessSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

// Run the same conversations against an installed archive and its public declarations.
mkdirSync(".data", { recursive: true })
const cwd = mkdtempSync(resolve(".data/package-"))
try {
  execFileSync("pnpm", ["pack", "--pack-destination", cwd], { stdio: "inherit" })
  const archive = readdirSync(cwd).find(name => name.endsWith(".tgz"))
  writeFileSync(resolve(cwd, "package.json"), '{"type":"module","private":true}')
  const run = (command, args) => execFileSync(command, args, { cwd, stdio: "inherit" })
  run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "./" + archive])
  for (const file of ["NOTICE", "LICENSE"]) accessSync(resolve(cwd, "node_modules/ai-protocols", file))
  const files = ["integration.test.ts", "matrix.test.ts", "gemini-sse.test.ts"]
  for (const file of files) {
    const test = readFileSync(resolve("test", file), "utf8")
    writeFileSync(resolve(cwd, file), test.replaceAll(/"\.\.\/src\/(\w+)\.ts"/g, '"ai-protocols/$1"'))
  }
  run("tsc", ["--ignoreConfig", "--strict", "--noEmit", "--module", "NodeNext", "--target", "ESNext", "--types", "node", ...files])
  run(process.execPath, ["--test", ...files])
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
