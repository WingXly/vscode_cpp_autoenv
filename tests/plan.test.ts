import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  assertCmakeUnchanged,
  formatPlan,
  planFor,
  previewCmakeModel,
} from "../src/generate"
import { syncBuildDirectory } from "../src/engine"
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

test("扫描后 CMakeLists 被手工修改时拒绝计划与格式化，避免旧模型覆盖", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const original = [
    "# cpp-plus-format: 1",
    "cmake_minimum_required(VERSION 3.20)",
    "project(app LANGUAGES CXX)",
    "add_executable(app)",
    "target_sources(app PRIVATE",
    "    main.cpp",
    ")",
    "",
  ].join("\n")
  await writeFile(join(p.root, "CMakeLists.txt"), original)
  const scanned: Project = {
    ...p,
    existing: true,
    managed: true,
    cmake: parseCmakeText(original),
    cmakeSource: original,
  }
  const manuallyEdited = original.replace("# cpp-plus-format: 1\n", "") +
    "# manual edit\n"
  await writeFile(join(p.root, "CMakeLists.txt"), manuallyEdited)
  await assert.rejects(
    assertCmakeUnchanged(scanned),
    /扫描后已被修改/,
  )
  await assert.rejects(planFor(scanned, scanned.options), /扫描后已被修改/)
  await assert.rejects(
    formatPlan({ ...scanned, managed: false }, "CMakeLists.txt.bak"),
    /扫描后已被修改/,
  )
  assert.equal(
    await readFile(join(p.root, "CMakeLists.txt"), "utf8"),
    manuallyEdited,
  )
})

test("格式化计划只包含 CMakeLists 与可选备份", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const original =
    "cmake_minimum_required(VERSION 3.20)\nproject(app LANGUAGES CXX)\nadd_executable(app main.cpp)\n"
  await writeFile(join(p.root, "CMakeLists.txt"), original)
  const scanned: Project = {
    ...p,
    existing: true,
    managed: false,
    cmake: parseCmakeText(original),
    cmakeSource: original,
  }
  const changes = await formatPlan(scanned, "CMakeLists.txt.bak")
  assert.deepEqual(
    changes.map((c) => c.file),
    ["CMakeLists.txt.bak", "CMakeLists.txt"],
  )
  assert.equal(changes[0].after, original)
  assert.ok(isManagedCmake(changes[1].after!))
  assert.ok(changes.every((c) => !c.file.startsWith(".vscode")))
})

test("新建工程结构预览会跟随需求变化", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const preview = previewCmakeModel(p, {
    ...p.options,
    name: "renamed",
    language: "C",
    type: "Static",
  })
  assert.equal(preview.project, "renamed")
  assert.deepEqual(preview.languages, ["C"])
  assert.equal(preview.targets[0].name, "renamed")
  assert.equal(preview.targets[0].type, "STATIC")
  assert.deepEqual(
    preview.targets[0].sources.map((x) => x.value),
    ["src/main.c"],
  )
})

test("实际构建目录与设置同步", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  await mkdir(join(p.root, ".vscode"), { recursive: true })
  await writeFile(
    join(p.root, ".vscode/settings.json"),
    JSON.stringify({
      "clangd.arguments": [
        "--log=verbose",
        "--compile-commands-dir=/old/build",
      ],
      "C_Cpp.default.compileCommands": "${workspaceFolder}/build/compile_commands.json",
      "cmake.buildDirectory": "${workspaceFolder}/build",
    }),
  )
  const o = { ...p.options, directory: "build", preset: false }
  const snapshot = join(p.root, "snapshot")
  await syncBuildDirectory(
    p.root,
    o,
    snapshot,
    () => {},
    [],
    join(p.root, "out", "dev"),
  )
  assert.equal(o.directory, "out/dev")
  const settings = json(
    await readFile(join(p.root, ".vscode/settings.json"), "utf8"),
  )
  assert.equal(
    settings["C_Cpp.default.compileCommands"],
    "${workspaceFolder}/out/dev/compile_commands.json",
  )
  assert.equal(settings["cmake.buildDirectory"], "${workspaceFolder}/out/dev")
  assert.ok(
    settings["clangd.arguments"].includes(
      "--compile-commands-dir=" + join(p.root, "out", "dev"),
    ),
  )
  assert.ok(settings["clangd.arguments"].includes("--log=verbose"))
  assert.ok(!settings["clangd.arguments"].some((x: string) => x === "--compile-commands-dir=/old/build"))
})
