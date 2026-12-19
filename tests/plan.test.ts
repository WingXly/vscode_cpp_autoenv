import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { planFor } from "../src/generate"
import { Options, Project, defaults, pack } from "../src/model"
import { commit, restore, json } from "../src/io"
import { isManagedCmake, parseCmakeText } from "../src/cmake"
async function sample(options: Partial<Options> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pack-plus-"))
  const p: Project = {
    root,
    source: [],
    entries: [],
    existing: false,
    make: false,
    versions: {},
    standards: {},
    folders: [],
    snap: false,
    env: "",
    targets: [],
    options: { ...defaults, ...options },
  }
  return p
}
test("独立安装，保留全部 15 个可选扩展", async () => {
  const data = json(await readFile("package.json", "utf8"))
  assert.equal(data.extensionPack,undefined)
  assert.equal(data.extensionDependencies,undefined)
  assert.equal(Object.keys(pack).length,15)
  assert.equal(data.displayName, "C/C++ Extension Pack++")
})
test("默认语言服务、反向切换与变更预览", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const snapshot = join(p.root, "snapshot")
  const settings = join(p.root, ".vscode", "settings.json")
  const a = await planFor(p, p.options)
  await assert.rejects(readFile(settings))
  await commit(p.root, a.changes, snapshot)
  const first = json(await readFile(settings, "utf8"))
  assert.equal(first["clangd.enable"], true)
  assert.equal(first["C_Cpp.intelliSenseEngine"], "disabled")
  const b = await planFor(p, { ...p.options, clangd: false })
  const off = json(
    b.changes.find((x) => x.file === ".vscode/settings.json")!.after,
  )
  assert.equal(off["clangd.enable"], false)
  assert.equal(off["C_Cpp.intelliSenseEngine"], "default")
  await restore(p.root, snapshot)
  await assert.rejects(readFile(settings))
})
test("未托管的手写 CMake 工程不会被自动改写，可显式生成受管格式", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const plan = await planFor(p, p.options)
  const before = plan.changes.find((c) => c.file === "CMakeLists.txt")!.after!
  assert.ok(isManagedCmake(before))
  const custom =
    before.split("\n").slice(1).join("\n") + "# user customization\n"
  assert.ok(!isManagedCmake(custom))
  await writeFile(join(p.root, "CMakeLists.txt"), custom)
  const unmanaged = {
    ...p,
    existing: true,
    managed: false,
    cmake: parseCmakeText(custom),
  }
  const keep = await planFor(unmanaged, p.options)
  assert.equal(
    keep.changes.some((c) => c.file === "CMakeLists.txt"),
    false,
  )
  assert.equal(await readFile(join(p.root, "CMakeLists.txt"), "utf8"), custom)
  const formatted = await planFor(unmanaged, { ...p.options, preset: false }, {
    cmake: unmanaged.cmake,
    format: true,
  })
  const after = formatted.changes.find(
    (c) => c.file === "CMakeLists.txt",
  )!.after!
  assert.ok(isManagedCmake(after))
  assert.match(after, /target_sources\(app PRIVATE/)
})
test("CMake 自动链接与含空格的直接编译路径", async (t) => {
  const p = await sample({ ports: ["fmt"], links: { fmt: "fmt fmt::fmt" } })
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const plan = await planFor(p, p.options)
  assert.match(
    plan.changes.find((x) => x.file === "CMakeLists.txt")!.after!,
    /target_link_libraries\(app PRIVATE\s+fmt::fmt\s*\)/,
  )
  assert.ok(
    isManagedCmake(
      plan.changes.find((x) => x.file === "CMakeLists.txt")!.after!,
    ),
  )
  assert.deepEqual(
    JSON.parse(plan.changes.find((x) => x.file === "vcpkg.json")!.after!)
      .dependencies,
    ["fmt"],
  )
  const d = await planFor(
    { ...p, source: ["src/c file.c", "src/main.cpp"] },
    { ...p.options, ports: [], mode: "Direct" },
  )
  const db = JSON.parse(
    d.changes.find((c) => c.file === "compile_commands.json")!.after!,
  )
  assert.ok(db[0].arguments.includes("./src/c file.c"))
  assert.ok(db[0].arguments.includes("-std=c11"))
  assert.ok(db[1].arguments.includes("-std=c++20"))
})
