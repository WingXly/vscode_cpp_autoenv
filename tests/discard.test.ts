import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CMAKE_MARKER } from "../src/cmake"
import { defaults, type Project } from "../src/model"
import { commit, read } from "../src/io"
import { discardPlan, legacyBackup } from "../src/discard"
import { applyConfig } from "../src/engine"

async function fixture(t: import("node:test").TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cpp-discard-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const p = {
    root,
    existing: true,
    formatted: true,
    managed: false,
    cmakeSource: CMAKE_MARKER + "\nproject(app)\n",
    options: { ...defaults, mode: "CMake", preset: true },
  } as Project
  const snapshot = join(root, "snapshot.json")
  const file = join(root, "CMakeLists.txt")
  await writeFile(file, p.cmakeSource!)
  return { p, root, file, snapshot }
}

test("接管失败后同时恢复原始 CMakeLists 和设置，保留备份", async (t) => {
  const { p, root, file, snapshot } = await fixture(t)
  const original = "add_subdirectory(portable)\n"
  await writeFile(file + ".bak", original)
  await commit(
    root,
    [
      {
        file: "CMakePresets.json",
        before: null,
        after: '{"configurePresets":[{"name":"cpp-plus"}]}',
      },
      { file: ".vscode/settings.json", before: null, after: "{}" },
    ],
    snapshot,
  )
  const { plan } = await discardPlan(p, snapshot, false)
  await commit(root, plan)
  assert.equal(await read(file), original)
  assert.equal(await read(file + ".bak"), original)
  assert.equal(await read(join(root, "CMakePresets.json")), null)
  assert.equal(await read(join(root, ".vscode/settings.json")), null)
})

test("放弃草稿不回滚无关快照，不覆盖后续编辑", async (t) => {
  const { p, file, root, snapshot } = await fixture(t)
  await commit(
    root,
    [{ file: ".clangd", before: null, after: "test" }],
    snapshot,
  )
  assert.deepEqual((await discardPlan(p, snapshot, false)).plan, [])
  await writeFile(file + ".bak", "original")
  await writeFile(file, "external edit")
  await assert.rejects(discardPlan(p, snapshot, false), /已变化/)
  assert.equal(await read(file), "external edit")
})

test("逐项放弃只过滤选中的文件，其他预览项仍写入", async (t) => {
  const { p, root, snapshot } = await fixture(t)
  const changes = await applyConfig(
    p,
    { ...p.options, format: true },
    snapshot,
    () => {},
    { scope: "settings", omitted: new Set([".vscode/settings.json"]) },
  )
  assert.deepEqual(
    changes.map((c) => c.file),
    [".clang-format"],
  )
  assert.equal(await read(join(root, ".vscode/settings.json")), null)
  assert.ok(await read(join(root, ".clang-format")))
})

test("旧备份只对尚未接管的格式化工程有效", async t => {
  const { p, file, snapshot } = await fixture(t)
  const backup = "CMakeLists.txt.bak"
  assert.equal(await legacyBackup(p, backup), null)
  await writeFile(file + ".bak", "project(old)")
  assert.equal(await legacyBackup(p, backup), "project(old)")
  for (const change of [{managed:true}, {buildReady:true}, {formatted:false}, {cmakeSource:"project(manual)"}]) {
    const project = { ...p, ...change }
    assert.equal(await legacyBackup(project, backup), null)
    assert.deepEqual((await discardPlan(project, snapshot, false, backup)).plan, [])
  }
})
