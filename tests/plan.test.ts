import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  assertCmakeUnchanged,
  analysisSettings,
  cmakeVars,
  formatPlan,
  planFor,
  previewCmakeModel,
} from "../src/generate"
import { applyConfig, syncBuildDirectory } from "../src/engine"
import { Options, Project, compilerBins, defaults, pack } from "../src/model"
import { commit, restore, json } from "../src/io"
import {
  isManagedCmake,
  parseCmakeText,
  parseCmakeProject,
  renderCmake,
} from "../src/cmake"
import { firstConfigurePreset, selectPreset } from "../src/presets"
import { discover } from "../src/inspect"
import { manifest } from "../src/packages"
import { Plan } from "../src/io"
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
test("子工程的版本不覆盖根工程，子文件变化后不能用旧结构接管", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  await mkdir(join(p.root, "lib"))
  const child = join(p.root, "lib/CMakeLists.txt")
  await writeFile(
    join(p.root, "CMakeLists.txt"),
    "project(root VERSION 1.0 LANGUAGES CXX)\nadd_subdirectory(lib EXCLUDE_FROM_ALL)\n",
  )
  await writeFile(
    child,
    "project(child VERSION 2.0 LANGUAGES C)\nadd_library(lib STATIC a.c)\n",
  )
  const { model, text, children } = await parseCmakeProject(p.root)
  assert.match(renderCmake(model), /project\(root VERSION 1.0 LANGUAGES CXX\)/)
  assert.ok(model.unsupported.some((x) => x.command === "add_subdirectory"))
  assert.ok(model.unsupported.some((x) => x.command === "project"))
  await writeFile(child, "add_library(lib STATIC b.c)\n")
  await assert.rejects(
    formatPlan({
      ...p,
      existing: true,
      cmake: model,
      cmakeSource: text,
      cmakeChildren: children,
    }),
    /lib\/CMakeLists.txt/,
  )
})
test("预设切换等待期间活动工程改变时停止重试", async () => {
  let calls = 0
  const select = async () => {
    calls++
  }
  await assert.rejects(
    selectPreset(
      "dev",
      "a",
      {},
      () => {},
      () => calls === 0,
      select,
    ),
    /活动工程/,
  )
  await selectPreset(
    "dev",
    "a",
    { configurePreset: { name: "dev" } },
    () => {},
    () => false,
    select,
  )
  assert.equal(calls, 1)
})
test("跳过显式禁用的预设并解析名称占位符", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  await writeFile(
    join(p.root, "CMakePresets.json"),
    JSON.stringify({
      configurePresets: [
        { name: "disabled", condition: false },
        { name: "dev", binaryDir: "${sourceDir}/out/${presetName}" },
      ],
    }),
  )
  assert.deepEqual(await firstConfigurePreset(p.root), {
    name: "dev",
    binaryDir: join(p.root, "out/dev"),
  })
})
test("vcpkg 多平台条目保留，自定义链接跨工作区可恢复，拒绝覆盖扫描后变更", async (t) => {
  const p = await sample({
    useVcpkg: true,
    ports: ["fmt"],
    links: { fmt: "fmt fmt::fmt-header-only" },
  })
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const deps = [
    { name: "fmt", platform: "linux", features: ["x"] },
    { name: "fmt", platform: "windows" },
  ]
  const raw = JSON.stringify({ dependencies: deps })
  const file = join(p.root, "vcpkg.json")
  await writeFile(file, raw)
  const plan = new Plan(p.root)
  await manifest(plan, p.options, raw)
  await commit(p.root, plan.changes)
  assert.deepEqual(json(await readFile(file, "utf8")).dependencies, deps)
  const latest = await discover(p.root)
  assert.deepEqual(latest.options.ports, ["fmt"])
  assert.deepEqual(latest.options.links, p.options.links)
  await writeFile(file, raw)
  await assert.rejects(
    manifest(new Plan(p.root), p.options, latest.manifestSource),
    /vcpkg.json/,
  )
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

test("配置失败时写入的快照仍对应本次应用", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const snapshot = join(p.root, "snapshot")
  const events: string[] = []
  await assert.rejects(
    applyConfig(
      p,
      p.options,
      snapshot,
      () => {},
      {},
      {
        onCommitted: async () => {
          events.push("snapshot")
        },
        configure: async () => {
          events.push("configure")
          throw Error("configure failed")
        },
      },
    ),
    /configure failed/,
  )
  assert.deepEqual(events, ["snapshot", "configure"])
  await restore(p.root, snapshot)
  await assert.rejects(readFile(join(p.root, "CMakeLists.txt")))
})
test("受管工程拒绝静默丢弃动态条目，手工注释不会被自动覆盖", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const file = join(p.root, "CMakeLists.txt")
  const model = previewCmakeModel(p, p.options)
  const raw = renderCmake(model)
  await writeFile(file, raw)
  const managed = { ...p, existing: true, managed: true, cmakeSource: raw }
  model.targets[0].includes.push({ scope: "PRIVATE", value: "${CUSTOM}" })
  await assert.rejects(
    planFor(managed, p.options, { cmake: model }),
    /往返校验/,
  )
  await writeFile(file, raw + "# keep me\n")
  const latest = await discover(p.root)
  assert.equal(latest.managed, false)
  assert.ok(
    !(await planFor(latest, latest.options)).changes.some(
      (c) => c.file === "CMakeLists.txt",
    ),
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

test("交叉编译、自定义 Toolchain 与 vcpkg 串联的 CMake 变量", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const cross = {
    ...p.options,
    targetEnv: "cross",
    targetTriple: "aarch64-linux-gnu",
    directory: "build-arm64",
  }
  assert.deepEqual(compilerBins(cross), ["aarch64-linux-gnu-gcc", "aarch64-linux-gnu-g++"])
  const vars = cmakeVars(p, cross)
  assert.equal(vars.CMAKE_C_COMPILER, "aarch64-linux-gnu-gcc")
  assert.equal(vars.CMAKE_CXX_COMPILER, "aarch64-linux-gnu-g++")
  assert.equal(vars.CMAKE_SYSTEM_NAME, "Linux")
  assert.equal(vars.CMAKE_SYSTEM_PROCESSOR, "aarch64")
  assert.equal(vars.CMAKE_CXX_STANDARD, cross.cpp)
  assert.equal(cmakeVars(p, { ...cross, compiler: "Clang" }).CMAKE_C_COMPILER_TARGET, "aarch64-linux-gnu")
  assert.throws(() => cmakeVars(p, { ...cross, targetTriple: "" }), /目标三元组/)

  const toolchain = {
    ...p.options,
    targetEnv: "toolchain",
    toolchainFile: "cmake/toolchain.cmake",
    useVcpkg: true,
    vcpkg: "/opt/vcpkg",
    vcpkgTriplet: "arm64-linux",
  }
  assert.deepEqual(compilerBins(toolchain), ["", ""])
  const vars2 = cmakeVars(p, toolchain)
  assert.equal(vars2.CMAKE_TOOLCHAIN_FILE, "/opt/vcpkg/scripts/buildsystems/vcpkg.cmake")
  assert.equal(vars2.VCPKG_CHAINLOAD_TOOLCHAIN_FILE, join(p.root, "cmake/toolchain.cmake").replace(/\\/g, "/"))
  assert.equal(vars2.VCPKG_TARGET_TRIPLET, "arm64-linux")
  assert.equal(vars2.CMAKE_C_COMPILER, undefined)
  assert.throws(
    () => cmakeVars(p, { ...toolchain, vcpkgTriplet: "" }),
    /vcpkg 目标 triplet/,
  )
})

test("clangd query-driver 仅保留当前编译器且重复应用会替换", async () => {
  const old = {
    "clangd.arguments": [
      "--log=verbose",
      "--query-driver=/old/compiler",
      "--compile-commands-dir=/old/build",
    ],
  }
  const next = analysisSettings("/work", "build", { ...defaults }, old, [
    "/usr/bin/arm-linux-gnueabihf-gcc",
    "/usr/bin/arm-linux-gnueabihf-g++",
  ])
  const args = next["clangd.arguments"]
  assert.ok(args.includes("--log=verbose"))
  assert.ok(!args.includes("--query-driver=/old/compiler"))
  assert.ok(args.includes("--query-driver=/usr/bin/arm-linux-gnueabihf-gcc,/usr/bin/arm-linux-gnueabihf-g++"))
})
