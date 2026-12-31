import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import type { TestContext } from "node:test"

/** Every file write, or only those of the `matching` bytes, saves half its text and fails. Returns the function that frees the disk. */
export function diskFull(t: TestContext, { matching }: { matching?: Buffer } = {}) {
  const write = fs.writeFileSync
  const failure = t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | Buffer, options?: fs.WriteFileOptions) => {
    if (matching && !(Buffer.isBuffer(data) && data.equals(matching))) return write(file, data, options)
    write(file, data.slice(0, data.length / 2), options)
    throw Object.assign(new Error("Disk full"), { code: "ENOSPC" })
  })
  const restore = () => {
    failure.mock.restore()
    syncBuiltinESMExports()
  }
  syncBuiltinESMExports()
  t.after(restore)
  return restore
}
