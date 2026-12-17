import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { attachments } from "../src/shared.js"

test("matches the complete attachment ID before the final extension", async () => {
  const files = attachments()
  onTestFinished(() => files.close())
  const dir = await files.path
  const image = (id: string) => ({ id, type: "image" as const, name: id + ".png", mimeType: "image/png", sizeBytes: 5 })
  await writeFile(join(dir, "photo.detail.png"), "other")
  await expect(files.images([image("photo")])).rejects.toThrow("Missing image attachment")
  await writeFile(join(dir, "photo.png"), "image")
  const results = await files.images([image("photo"), image("photo.detail")])
  expect(results.map(file => Buffer.from(file.data, "base64").toString())).toEqual(["image", "other"])
})
