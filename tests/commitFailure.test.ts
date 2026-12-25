import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commit } from "../src/io"

async function fixture(files: Record<string, string>) {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-commit-failure-"))
  for (const [file, text] of Object.entries(files))
    await fs.writeFile(join(root, file), text)
  const snapshot = join(root, "snapshot.json")
  const events: { file: string; text: string | null }[] = []
  const replace = async (
    file: string,
    text: string | null,
    fail = false,
  ) => {
    events.push({ file, text })
    if (fail) throw Error("simulated disk failure")
    if (text === null) await fs.unlink(file)
    else await fs.writeFile(file, text)
  }
  return { root, snapshot, events, replace }
}

test("第二个文件写入失败：第一个文件恢复原文，失败文件未改动，不写快照", async () => {
  const f = await fixture({ "a.txt": "A0", "b.txt": "B0" })
  try {
    const changes = [
      { file: "a.txt", before: "A0", after: "A1" },
      { file: "b.txt", before: "B0", after: "B1" },
    ]
    await assert.rejects(
      commit(f.root, changes, f.snapshot, undefined, async (file, text) =>
        f.replace(file, text, file.endsWith("b.txt") && text === "B1"),
      ),
      /simulated disk failure/,
    )
    assert.equal(await fs.readFile(join(f.root, "a.txt"), "utf8"), "A0")
    assert.equal(await fs.readFile(join(f.root, "b.txt"), "utf8"), "B0")
    await assert.rejects(fs.stat(f.snapshot))
    assert.deepEqual(
      f.events.map((e) => [e.file.endsWith("a.txt") ? "a" : e.file.endsWith("b.txt") ? "b" : "snap", e.text]),
      [
        ["a", "A1"],
        ["b", "B1"],
        ["a", "A0"],
      ],
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test("第三个文件写入失败：已写文件按逆序恢复，快照不落盘", async () => {
  const f = await fixture({ "a.txt": "A0", "b.txt": "B0", "c.txt": "C0" })
  try {
    const changes = [
      { file: "a.txt", before: "A0", after: "A1" },
      { file: "b.txt", before: "B0", after: "B1" },
      { file: "c.txt", before: "C0", after: "C1" },
    ]
    await assert.rejects(
      commit(f.root, changes, f.snapshot, undefined, async (file, text) =>
        f.replace(file, text, file.endsWith("c.txt") && text === "C1"),
      ),
      /simulated disk failure/,
    )
    for (const [file, text] of [["a.txt", "A0"], ["b.txt", "B0"], ["c.txt", "C0"]])
      assert.equal(await fs.readFile(join(f.root, file), "utf8"), text)
    await assert.rejects(fs.stat(f.snapshot))
    const name = (file: string) =>
      file.endsWith("a.txt") ? "a" : file.endsWith("b.txt") ? "b" : file.endsWith("c.txt") ? "c" : "snap"
    assert.deepEqual(
      f.events.map((e) => [name(e.file), e.text]),
      [
        ["a", "A1"],
        ["b", "B1"],
        ["c", "C1"],
        ["b", "B0"],
        ["a", "A0"],
      ],
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})
