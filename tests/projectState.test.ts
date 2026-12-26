import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { ProjectStateRepository, type StateStore } from "../src/state/projectState"
import { defaults, type Options } from "../src/model"
import { discover } from "../src/inspect"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"

class FakeStore implements StateStore {
  data: Record<string, any> = {}
  writes: { key: string; value: any }[] = []
  get<T>(key: string): T | undefined {
    return key in this.data ? (JSON.parse(JSON.stringify(this.data[key])) as T) : undefined
  }
  update(key: string, value: unknown): Promise<void> {
    this.writes.push({
      key,
      value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
    })
    if (value === undefined) delete this.data[key]
    else this.data[key] = JSON.parse(JSON.stringify(value))
    return Promise.resolve()
  }
}

const root = "/work/cpp plus"
const hash = createHash("sha256").update(root).digest("hex")
const base = () => {
  const store = new FakeStore()
  return {
    store,
    state: new ProjectStateRepository(store, "/storage"),
  }
}
const option = (mode: Options["mode"] = "CMake"): Options => ({ ...defaults, mode })

test("非法持久化模式不覆盖 Makefile 自动检测，保留其他偏好", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "cpp-mode-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(join(dir, "Makefile"), "all:\n")
  const { state, store } = base()
  const key = state.projectKey(dir)
  await store.update(key, { ...defaults, mode: "constructor", cpp: "23" })
  for (const value of [undefined, "obsolete"]) {
    await store.update(key + ".mode", value)
    assert.equal(state.selectedMode(dir), undefined)
    assert.equal(Object.hasOwn(state.options(dir)!, "mode"), false)
  }
  const p = await discover(dir, state.options(dir))
  assert.equal(p.options.mode, "Make")
  assert.equal(p.options.cpp, "23")
  await state.setMode(dir, "Active")
  assert.equal(state.selectedMode(dir), "Active")
})

test("状态仓库保留旧键名、hash、快照路径与空串/undefined 哨兵", async () => {
  const { store, state } = base()
  assert.equal(state.projectKey(root), hash)
  assert.equal(state.snapshotPath(root), join("/storage", hash + ".json"))
  await state.setMode(root, "Manual")
  await state.setEntry(root, "build", "")
  await state.clearStaleTestEntry(root)
  await state.setOwnedFiles(root, ["a/CMakeLists.txt"])
  assert.deepEqual(store.writes, [
    { key: hash + ".mode", value: "Manual" },
    { key: hash + ".buildEntry", value: "" },
    { key: hash + ".testEntry", value: undefined },
    { key: hash + ".ownedFiles", value: ["a/CMakeLists.txt"] },
  ])
  assert.equal(state.buildEntry(root), "")
  assert.equal(state.testEntry(root), undefined)
  assert.equal(state.selectedMode(root), "Manual")
  await state.setOptions(root, option("Direct"))
  await state.clearMode(root)
  assert.equal(state.selectedMode(root), "Direct", "未选模式时回退到已保存 options.mode")
  await state.clearStaleBuildEntry(root)
  assert.deepEqual(store.writes.at(-1), { key: hash + ".buildEntry", value: "" })
})

test("提交记录先写 before 与 failedWrite；局部编辑只记录 before", async () => {
  const { store, state } = base()
  await state.recordFilesCommitted(root, undefined)
  assert.deepEqual(store.writes, [
    { key: hash + ".before", value: null },
    { key: hash + ".failedWrite", value: true },
  ])
  store.writes.length = 0
  const previous = option("Direct")
  await state.recordLocalCommit(root, previous)
  assert.deepEqual(store.writes, [{ key: hash + ".before", value: previous }])
  assert.equal(store.data[hash + ".failedWrite"], true, "局部编辑不清其它写入标记")
})

test("apply 完成状态按原有次序写入，full/configure/dependencies/settings 各自保留差异", async () => {
  for (const scope of ["full", "configure", "dependencies", "settings"] as const) {
    const { store, state } = base()
    const o = option("CMake")
    await state.completeApply(root, o, { scope, dependencySource: "/work/cpp plus/app" })
    assert.deepEqual(
      store.writes.map((w) => w.key.slice(hash.length)),
      scope === "full"
        ? [".verified", ".needsConfigure", "", ".dependencySource", ".mode"]
        : scope === "settings"
          ? ["", ".dependencySource", ".mode"]
          : [".needsConfigure", "", ".dependencySource", ".mode"],
      scope,
    )
    assert.equal(state.needsConfigure(root), scope === "dependencies")
    assert.equal(state.options(root)?.mode, "CMake")
    assert.equal(state.dependencySource(root), "/work/cpp plus/app")
  }
  const { store, state } = base()
  await state.recordFilesCommitted(root, option())
  await state.clearFailedWrite(root)
  await state.retireBackup(root)
  assert.deepEqual(store.writes.slice(-2).map((w) => w.key.slice(hash.length)), [
    ".failedWrite",
    ".backup",
  ])
})

test("非 CMake 应用清 builtEntry，full 仍清 verified；不写 needsConfigure 或 dependencySource", async () => {
  const { store, state } = base()
  await state.completeApply(root, option("Direct"), {
    scope: "full",
    dependencySource: "/unused",
  })
  assert.deepEqual(store.writes.map((w) => w.key.slice(hash.length)), [
    ".builtEntry",
    ".verified",
    "",
    ".mode",
  ])
})

test("discard 区分回滚、恢复备份与普通草稿的清理范围", async () => {
  const { store, state } = base()
  await state.setOptions(root, option())
  await state.recordFilesCommitted(root, option("Direct"))
  await state.markVerified(root, "rev")
  await state.markNeedsConfigure(root, true)
  await state.markBuiltEntry(root, "app/CMakeLists.txt")
  store.writes.length = 0

  // 普通草稿：只清 mode。
  await state.finishDiscard(root, { rollback: false, restored: false })
  assert.deepEqual(store.writes.map((w) => w.key.slice(hash.length)), [".mode"])
  assert.equal(state.verified(root), "rev")
  assert.equal(state.builtEntry(root), "app/CMakeLists.txt")

  // soft-restored：清理恢复标志，但不动 options/builtEntry。
  store.writes.length = 0
  await state.finishDiscard(root, { rollback: false, restored: true })
  assert.deepEqual(store.writes.map((w) => w.key.slice(hash.length)), [
    ".verified",
    ".needsConfigure",
    ".failedWrite",
    ".backup",
    ".mode",
  ])
  assert.equal(state.options(root)?.mode, "CMake")
  assert.equal(state.builtEntry(root), "app/CMakeLists.txt")

  // rollback：恢复 before，清 verified/needs/failed/mode/builtEntry，保留 backup。
  store.writes.length = 0
  await state.finishDiscard(root, { rollback: true, restored: false })
  assert.deepEqual(store.writes.map((w) => w.key.slice(hash.length)), [
    "",
    ".verified",
    ".needsConfigure",
    ".failedWrite",
    ".mode",
    ".builtEntry",
  ])
  assert.equal(state.options(root)?.mode, "Direct")
  assert.equal(state.builtEntry(root), undefined)
  assert.equal(store.data[hash + ".backup"], undefined)
})

test("undo 先清标志与入口，再恢复 before 中的 options", async () => {
  const { store, state } = base()
  await state.setOptions(root, option())
  await state.recordFilesCommitted(root, option("Make"))
  store.writes.length = 0
  await state.finishUndo(root)
  assert.deepEqual(store.writes.map((w) => w.key.slice(hash.length)), [
    ".builtEntry",
    ".failedWrite",
    ".verified",
    ".mode",
    ".needsConfigure",
    "",
  ])
  assert.equal(state.options(root)?.mode, "Make")
  assert.equal(state.verified(root), undefined)
  assert.equal(state.selectedMode(root), "Make")
})

test("scan 规范化只改失效入口、授权和应退役的旧备份", async () => {
  const { store, state } = base()
  await state.setOwnedFiles(root, ["a", "b"])
  await state.retireBackup(root)
  assert.deepEqual(store.writes.map((w) => w.key.slice(hash.length)), [
    ".ownedFiles",
    ".backup",
  ])
})
