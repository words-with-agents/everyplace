#!/usr/bin/env node
import "../src/sqlite-warning.mjs"
import { main } from "../src/main.mjs"

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code },
  (error) => {
    console.error(error.message)
    process.exitCode = 1
  },
)
