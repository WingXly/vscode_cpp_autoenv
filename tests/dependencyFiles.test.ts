import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scanCmakeGraph } from "../src/cmakeGraph"
import { initCmakeSyntax } from "../src/cmakeSyntax"
import { collectDependencyFiles } from "../src/dependencyFiles"
import { discover } from "../src/inspect"
import { bindDependency, editLinks } from "../src/linking"
import { scopeFor } from "../src/scope"
import { scopedPlan } from "../src/generate"
import { commit } from "../src/io"
import { allowsDependencies, type Project } from "../src/model"

const first = "entry/a/CMakeLists.txt",
  second = "entry/b/CMakeLists.txt"
const text = "# handwritten\nadd_executable(app main.cpp)\n"
async function fixture(t: TestContext) {
  await initCmakeSyntax()
  const root = await mkdtemp(join(tmpdir(), "autoenv-links-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const sub of ["a", "b"])
    await mkdir(join(root, "entry", sub), { recursive: true })
  await writeFile(
    join(root, "entry/CMakeLists.txt"),
    "project(sample CXX)\nadd_subdirectory(a)\nadd_subdirectory(b)\n",
  )
  await writeFile(join(root, first), text)
  await writeFile(join(root, second), "add_library(core STATIC lib.cpp)\n")
  await writeFile(
    join(root, "vcpkg.json"),
    '{"dependencies":["other-project"]}',
  )
  return async () => {
    const p = await discover(
      root,
      { mode: "CMake" },
      [root],
      undefined,
      join(root, "entry"),
    )
    p.existing = true
    p.availableModules = ["fmt"]
    p.cmakeGraph = await scanCmakeGraph(
      root,
      p.options,
      { build: "entry/CMakeLists.txt" },
      undefined,
      [first, second],
    )
    await collectDependencyFiles(p)
    return p
  }
}
function add(p: Project, target: string, value: string) {
  return editLinks(p, p.options, p.cmake!, target, [
    { value, scope: "PRIVATE" },
  ])
}
async function preview(p: Project, edit: ReturnType<typeof add>) {
  const scope = scopeFor(p, edit.options, edit.model)
  assert.equal(scope, "dependencies")
  return scopedPlan(p, edit.options, scope, { cmake: edit.model })
}

test("两个页面生成相同依赖区块，复用系统模块且按目标写入", async (t) => {
  const scan = await fixture(t)
  const p = await scan()
  assert.deepEqual(p.options.ports, [])
  const ui = add(p, "app", "fmt::fmt")
  const pkg = bindDependency(
    p,
    { model: p.cmake!, options: p.options },
    true,
    "fmt",
    "",
    [{ target: "app", scope: "PRIVATE" }],
  )
  const plan = await preview(p, ui)
  assert.deepEqual(plan.changes, (await preview(p, pkg)).changes)
  assert.deepEqual(
    plan.changes.map((x) => x.file),
    [first],
  )
  assert.ok(plan.changes[0].after!.startsWith(text))
  assert.match(plan.changes[0].after!, /pkg_check_modules.*fmt/)
  await commit(p.root, plan.changes)
  const next = await scan()
  const more = await preview(next, add(next, "core", "fmt::fmt"))
  assert.deepEqual(
    more.changes.map((x) => x.file),
    [second],
  )
  assert.match(more.changes[0].after!, /find_package\(PkgConfig REQUIRED\)/)
  const removed = editLinks(next, next.options, next.cmake!, "app", [])
  const undo = await scopedPlan(next, removed.options, "configure", {
    cmake: removed.model,
  })
  assert.equal(undo.changes.find((c) => c.file === first)?.after, text)
})

test("子目录入口的 vcpkg 清单与目标文件分开写入，移除最后一条链接同步清单", async (t) => {
  const scan = await fixture(t)
  const p = await scan()
  const plan = await preview(p, add(p, "app", "nlohmann_json::nlohmann_json"))
  assert.ok(plan.changes.some((x) => x.file === "entry/vcpkg.json"))
  assert.ok(plan.changes.some((x) => x.file === "entry/CMakePresets.json"))
  assert.match(
    plan.changes.find((c) => c.file === first)!.after!,
    /find_package\(nlohmann_json REQUIRED\)/,
  )
  await commit(p.root, plan.changes)
  const next = await scan()
  assert.deepEqual(next.options.ports, ["nlohmann-json"])
  const removed = editLinks(next, next.options, next.cmake!, "app", [])
  assert.deepEqual(removed.options.ports, [])
  const undo = await scopedPlan(next, removed.options, "configure", {
    cmake: removed.model,
  })
  assert.deepEqual(
    JSON.parse(undo.changes.find((c) => c.file === "entry/vcpkg.json")!.after!)
      .dependencies,
    [],
  )
  assert.equal(undo.changes.find((c) => c.file === first)?.after, text)
  assert.equal(
    await readFile(join(p.root, "vcpkg.json"), "utf8"),
    '{"dependencies":["other-project"]}',
  )
})

test("拒绝无效导入目标、未授权文件和过期快照", async (t) => {
  const p = await (await fixture(t))()
  assert.throws(() => add(p, "app", "nosuch::nosuch"), /未识别/)
  p.cmakeGraph!.ownedFiles = [second]
  await assert.rejects(preview(p, add(p, "app", "fmt")), /允许编辑/)
  p.cmakeGraph!.ownedFiles = []
  assert.equal(allowsDependencies(p), false)
  p.cmakeGraph!.ownedFiles = [first]
  await writeFile(join(p.root, first), text + "# edited\n")
  await assert.rejects(preview(p, add(p, "app", "fmt")), /变化|修改/)
})
