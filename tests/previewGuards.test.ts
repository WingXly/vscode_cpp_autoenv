import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { assertPreviewSelection, stalePreviewFile } from "../src/application/preview"
import { verifyRequiresFull } from "../src/application/request"
import type { Change } from "../src/io"

const preview: Change[] = [
  { file: "a.txt", before: "old-a", after: "new-a" },
  { file: "b.txt", before: null, after: "new-b" },
]

test("预览守卫：全部排除报错，部分排除只核对保留项", async () => {
  assert.doesNotThrow(() => assertPreviewSelection(preview, new Set()))
  assert.doesNotThrow(() => assertPreviewSelection(preview, new Set(["a.txt"])))
  assert.throws(
    () => assertPreviewSelection(preview, new Set(["a.txt", "b.txt"])),
    /至少保留一项/,
  )
  const disk: Record<string, string | null> = {
    [join("root", "a.txt")]: "old-a",
    [join("root", "b.txt")]: "other",
  }
  assert.equal(
    await stalePreviewFile("root", preview, new Set(["b.txt"]), async (file) => disk[file] ?? null),
    undefined,
    "被排除的文件不参与过期核对",
  )
  assert.equal(
    await stalePreviewFile("root", preview, new Set(), async (file) => disk[file] ?? null),
    "b.txt",
  )
})

test("独立 verify 仅在已托管或已构建且待配置时提升为 full", () => {
  assert.equal(verifyRequiresFull({ managed: true, buildReady: false, needsConfigure: true }), true)
  assert.equal(verifyRequiresFull({ managed: false, buildReady: true, needsConfigure: true }), true)
  assert.equal(verifyRequiresFull({ managed: false, buildReady: false, needsConfigure: true }), false)
  assert.equal(verifyRequiresFull({ managed: true, buildReady: true, needsConfigure: false }), false)
})
