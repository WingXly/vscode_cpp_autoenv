import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  assertCmakeUnchanged,
  analysisSettings,
  cmakeVars,
  compileConfigActive,
  scopedPlan,
  planFor,
  previewCmakeModel,
} from "../src/generate"
import {
  applyConfig,
  verify,
  elfMachineForTarget,
  missingVcpkgPorts,
  syncBuildDirectory,
} from "../src/engine"
import { Options, Project, compilerBins, defaults, pack } from "../src/model"
import { commit, restore, json } from "../src/io"
import {
  CMAKE_MARKER,
  isManagedCmake,
  parseCmakeText,
  parseCmakeProject,
  renderCmake,
} from "../src/cmake"
import { firstConfigurePreset, selectPreset, configureOnce, ConfigurationFailed } from "../src/presets"
import { discover } from "../src/inspect"
import { manifest, dependencyEnvironment } from "../src/packages"
import { currentHost } from "../src/host/environment"
import { Plan } from "../src/io"
const nativeTriplet = currentHost().defaultTriplet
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
test("自行管理仅更新编辑器，保留外部构建文件与编译数据库路径", async t=>{
  const p=await sample({mode:"Manual",ports:["fmt"],system:["zlib"],useVcpkg:true})
  t.after(()=>rm(p.root,{recursive:true,force:true}))
  await mkdir(join(p.root,".vscode"))
  const settings=join(p.root,".vscode/settings.json")
  await writeFile(settings,JSON.stringify({"clangd.arguments":["--compile-commands-dir=/ros/build"],"C_Cpp.default.compileCommands":"/ros/build/compile_commands.json"}))
  const plan=await planFor(p,p.options)
  assert.deepEqual(plan.changes.map(c=>c.file).sort(),[".vscode/extensions.json",".vscode/settings.json"])
  const hooks={configure:async()=>assert.fail("配置被调用"),build:async()=>assert.fail("构建被调用")}
  await applyConfig(p,p.options,join(p.root,"snapshot"),()=>{}, {},hooks)
  await verify(p,p.options,()=>{},hooks)
  const after=json(await readFile(settings,"utf8"))
  assert.ok(after["clangd.arguments"].includes("--compile-commands-dir=/ros/build"))
  assert.equal(after["C_Cpp.default.compileCommands"],"/ros/build/compile_commands.json")
})
test("高校镜像使用只读 vcpkg 资产缓存",async t=>{
  const p=await sample({useVcpkg:true})
  t.after(()=>rm(p.root,{recursive:true,force:true}))
  for(const assetMirror of ["https://mirrors.tuna.tsinghua.edu.cn/vcpkg-ce/cache/","https://mirrors.ustc.edu.cn/vcpkg/assets/"]){
    const plan=await planFor(p,{...p.options,assetMirror})
    const preset=json(plan.changes.find(c=>c.file==="CMakePresets.json")!.after).configurePresets[0]
    assert.equal(preset.environment.X_VCPKG_ASSET_SOURCES,"x-azurl,"+assetMirror+",,read")
  }
})
test("项目镜像写入预设，不修改用户的 CMake Tools 环境", async (t) => {
  const p = await sample({useVcpkg:true, assetMirror:"https://cache.example/vcpkg"})
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const plan = await planFor(p, p.options)
  const preset = json(plan.changes.find(x=>x.file==="CMakePresets.json")!.after).configurePresets[0]
  const source = "x-azurl,https://cache.example/vcpkg/,,read"
  assert.equal(preset.environment.X_VCPKG_ASSET_SOURCES,source)
  await mkdir(join(p.root,".vscode"))
  await writeFile(join(p.root,".vscode/settings.json"), JSON.stringify({
    "cmake.environment":{KEEP:"yes",X_VCPKG_ASSET_SOURCES:source},
  }))
  const clear = await planFor(p, {...p.options,assetMirror:""})
  const settings = json(clear.changes.find(x=>x.file===".vscode/settings.json")!.after)
  assert.deepEqual(settings["cmake.environment"],{KEEP:"yes",X_VCPKG_ASSET_SOURCES:source})
})
test("共享项目环境按需启用，预览不落盘，保留原有忽略规则", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  await writeFile(join(p.root, ".gitignore"), "custom\r\n# keep")
  const plain = await planFor(p, p.options)
  assert.ok(
    !plain.changes.some((c) => [".gitignore", "vcpkg.json"].includes(c.file)),
  )
  const o = { ...p.options, useVcpkg: true }
  const plan = await planFor(p, o)
  const content = (file: string) =>
    plan.changes.find((c) => c.file === file)!.after!
  assert.equal(content(".gitignore"), "custom\r\n# keep\r\n/.venv_cxx/\r\n")
  assert.deepEqual(json(content("vcpkg.json")).dependencies, [])
  const vars = json(content("CMakePresets.json")).configurePresets[0]
    .cacheVariables
  assert.equal(
    vars.VCPKG_INSTALLED_DIR,
    "${sourceDir}/.venv_cxx/" + nativeTriplet,
  )
  assert.equal((await dependencyEnvironment(p.root)).exists, false)
  assert.equal(json(content(".vscode/settings.json"))["cmake.useCMakePresets"], "always")
  assert.equal(json(content(".vscode/settings.json"))["cmake.configureSettings"], undefined)
  await assert.rejects(
    planFor(p, {
      ...o,
      targetEnv: "cross",
      targetTriple: "arm-linux-gnueabihf",
      vcpkgTriplet: "..",
    }),
    /triplet/,
  )
  await commit(p.root, plan.changes)
  const latest = await discover(p.root, o)
  assert.ok(
    !(await planFor(latest, latest.options)).changes.some(
      (c) => c.file === ".gitignore",
    ),
  )
})
test("环境清单按完整 triplet 过滤并忽略 feature 与工具包", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const dir = join(p.root, ".venv_cxx", "arm64-linux", "vcpkg")
  await mkdir(dir, { recursive: true })
  const row =
    "Package: fmt\nVersion: 11\nArchitecture: arm64-linux\nStatus: install ok installed"
  await writeFile(
    join(dir, "status"),
    [
      row,
      "Feature: core\n" + row,
      row.replace("arm64-linux", "arm64-linux-musl"),
      row.replace("arm64-linux", "x64-linux"),
    ].join("\n\n"),
  )
  const state = await dependencyEnvironment(p.root)
  assert.deepEqual(state.installed, [
    { name: "fmt", triplet: "arm64-linux", version: "11" },
  ])
  await writeFile(join(p.root, ".venv_cxx", "foreign"), "keep")
  assert.ok((await dependencyEnvironment(p.root)).warning)
})
test("新工程单独安装不产生链接，多目标作用域与预览保持一致", async (t) => {
  const p = await sample({ ports: ["fmt"], links: { fmt: "" } })
  t.after(() => rm(p.root, { recursive: true, force: true }))
  p.source = p.entries = ["app.cpp", "tool.cpp"]
  const first = await planFor(p, p.options)
  assert.deepEqual(
    json(first.changes.find((c) => c.file === "vcpkg.json")!.after)
      .dependencies,
    ["fmt"],
  )
  assert.doesNotMatch(
    first.changes.find((c) => c.file === "CMakeLists.txt")!.after!,
    /find_package|target_link_libraries/,
  )
  p.options.links.fmt = "fmt fmt::fmt"
  p.options.linkChoices = { fmt: [{ target: "tool", scope: "PUBLIC" }] }
  const next = await planFor(p, p.options)
  const doc = parseCmakeText(
    next.changes.find((c) => c.file === "CMakeLists.txt")!.after!,
  )
  assert.deepEqual(
    doc.targets.map((t) => t.links),
    [[], [{ scope: "PUBLIC", value: "fmt::fmt" }]],
  )
  p.options.linkChoices.fmt = []
  assert.deepEqual(previewCmakeModel(p, p.options).packages, [])
})
test("独立安装，保留全部 15 个可选扩展", async () => {
  const data = json(await readFile("package.json", "utf8"))
  assert.equal(data.extensionPack,undefined)
  assert.equal(data.extensionDependencies,undefined)
  assert.equal(Object.keys(pack).length,15)
  assert.equal(data.displayName, "C/C++ AutoEnv")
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
    assertCmakeUnchanged({
      ...p,
      existing: true,
      cmake: model,
      cmakeSource: text,
      cmakeChildren: children,
    }),
    /lib\/CMakeLists.txt/,
  )
})
test("中断、忙碌或配置失败只请求一次，不自动重试", async () => {
  for (const status of [-1, 1, 130, "already running", "Canceled"]) {
    let calls = 0
    const project = {
      async configure() { assert.fail("不能切换 API 重试") },
      async configureWithResult() {
        calls++
        if(typeof status === "string") throw Error(status)
        return {exitCode: status}
      },
    }
    await assert.rejects(configureOnce(project, () => {}), (e: unknown) =>
      e instanceof ConfigurationFailed && e.message === "项目配置失败")
    assert.equal(calls, 1)
  }
  let legacyCalls = 0
  await assert.rejects(configureOnce({
    async configure() { legacyCalls++; throw Error("code -1") },
  }, () => {}), /项目配置失败/)
  assert.equal(legacyCalls, 1)
})
test("已有预设不重新选择，取消预设切换不重试", async () => {
  let calls = 0
  const cancel = async () => { calls++; throw Error("cancelled") }
  await selectPreset("dev", "a", { configurePreset: {name:"dev"} }, () => {}, () => true, cancel)
  assert.equal(calls, 0)
  await assert.rejects(selectPreset("dev", "a", {}, () => {}, () => true, cancel), /cancelled/)
  assert.equal(calls, 1)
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
test("未托管的手写 CMake 工程不会被自动改写，可直接配置", async (t) => {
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
  const applied = await scopedPlan(unmanaged,{...p.options},"full")
  assert.ok(!applied.changes.some(c=>c.file.startsWith("CMakeLists.txt")))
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

test("扫描后 CMakeLists 被手工修改时拒绝过期计划，避免旧模型覆盖", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const original = [
    CMAKE_MARKER,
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
  const manuallyEdited = original.replace(CMAKE_MARKER + "\n", "") +
    "# manual edit\n"
  await writeFile(join(p.root, "CMakeLists.txt"), manuallyEdited)
  await assert.rejects(
    assertCmakeUnchanged(scanned),
    /扫描后已被修改/,
  )
  await assert.rejects(planFor(scanned, scanned.options), /扫描后已被修改/)
  await assert.rejects(
    assertCmakeUnchanged({ ...scanned, managed: false }),
    /扫描后已被修改/,
  )
  assert.equal(
    await readFile(join(p.root, "CMakeLists.txt"), "utf8"),
    manuallyEdited,
  )
})

test("子目录入口保留原文，Preset 写到入口旁", async (t) => {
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
  await mkdir(join(p.root,"app"))
  await writeFile(join(p.root,"app","CMakeLists.txt"),original)
  const {scanCmakeGraph}=await import("../src/cmakeGraph")
  scanned.cmakeGraph=await scanCmakeGraph(p.root,p.options,{build:"app/CMakeLists.txt"})
  const {changes}=await scopedPlan(scanned,{...p.options},"full")
  assert.ok(!changes.some(c=>c.file.includes("CMakeLists.txt")))
  assert.ok(changes.some(c=>c.file==="app/CMakePresets.json"))
  assert.ok(!changes.some(c=>c.file==="CMakePresets.json"))
  assert.match(changes.find(c=>c.file===".vscode/settings.json")!.after!,/workspaceFolder\}\/app/)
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
test("改名后仍识别旧版受管标记，扫描不改写工程", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const o = { ...p.options }
  await commit(p.root, (await planFor(p, o)).changes)
  const file = join(p.root, "CMakeLists.txt")
  const raw = await readFile(file, "utf8")
  assert.match(raw.split("\n")[0], /\[vscode-cpp-autoenv\]/)
  const old = raw.replace("[vscode-cpp-autoenv]", "[C/C++ Extension Pack++]")
  await writeFile(file, old)
  assert.equal((await discover(p.root, o)).formatted, true)
  assert.equal(await readFile(file, "utf8"), old)
})

test("旧开关不再影响验证通过的工程，外部修改仍会锁定编辑", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  assert.ok(!Object.hasOwn(p.options, "preset"))
  const o = { ...p.options }
  await commit(p.root, (await planFor(p, o)).changes)
  const pending = await discover(p.root, o)
  assert.equal(pending.formatted, true)
  assert.equal(pending.managed, false)
  assert.ok(pending.cmakeRevision)
  const scan = (options: Partial<Options>) =>
    discover(p.root, options, [p.root], pending.cmakeRevision)
  assert.equal((await scan({})).managed, true)
  for (const preset of [false, true]) {
    const restored = await scan({ ...o, preset } as Options)
    assert.equal(restored.managed, true)
    assert.ok(!Object.hasOwn(restored.options, "preset"))
  }
  assert.equal((await scan(o)).managed, true)
  for (const file of ["CMakePresets.json", "CMakeLists.txt"]) {
    const path = join(p.root, file)
    const raw = await readFile(path, "utf8")
    await writeFile(path, raw + "\n")
    assert.equal((await scan(o)).managed, false)
    await writeFile(path, raw)
  }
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
  const o = { ...p.options, directory: "build" }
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
  assert.equal(settings["cmake.buildDirectory"], "${workspaceFolder}/build")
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
  assert.equal(vars.CPPPLUS_TARGET_ENV, "cross")
  assert.equal(vars.CPPPLUS_TARGET_TRIPLE, "aarch64-linux-gnu")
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
  assert.equal(vars2.CPPPLUS_TARGET_ENV, "toolchain")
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

test("自动使用 Preset，保留用户工作区中的其他 CMake 设置", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const file = join(p.root, ".vscode", "settings.json")
  await mkdir(join(p.root, ".vscode"), { recursive: true })
  await writeFile(
    file,
    JSON.stringify({
      "cmake.useCMakePresets": "always",
      "cmake.configureSettings": {
        USER_FLAG: "keep",
        CMAKE_C_COMPILER: "old-gcc",
        CMAKE_SYSTEM_PROCESSOR: "aarch64",
        CMAKE_CXX_COMPILER_TARGET: "aarch64-linux-gnu",
        CMAKE_SYSROOT: "/opt/target",
        CMAKE_FIND_ROOT_PATH_MODE_LIBRARY: "ONLY",
        VCPKG_CHAINLOAD_TOOLCHAIN_FILE: "/tmp/chain.cmake",
        VCPKG_TARGET_TRIPLET: "arm64-linux",
      },
    }),
  )
  const o = { ...p.options, targetEnv: "native" as const }
  const plan = await planFor(p, o)
  const settings = json(
    plan.changes.find((c) => c.file === ".vscode/settings.json")!.after,
  )
  assert.equal(settings["cmake.configureSettings"].USER_FLAG, "keep")
  assert.equal(settings["cmake.configureSettings"].CMAKE_C_COMPILER, "old-gcc")
  const vars = json(plan.changes.find(c => c.file === "CMakePresets.json")!.after).configurePresets[0].cacheVariables
  for (const key of [
    "CMAKE_SYSTEM_PROCESSOR",
    "CMAKE_CXX_COMPILER_TARGET",
    "CMAKE_SYSROOT",
    "CMAKE_FIND_ROOT_PATH_MODE_LIBRARY",
    "VCPKG_CHAINLOAD_TOOLCHAIN_FILE",
    "VCPKG_TARGET_TRIPLET",
    "CPPPLUS_TARGET_ENV",
    "CPPPLUS_TARGET_TRIPLE",
  ])
    assert.equal(vars[key], undefined, key)
  assert.equal(vars.CMAKE_C_COMPILER, "gcc")
  assert.equal(vars.CMAKE_CXX_COMPILER, "g++")
})

test("受管 Preset 恢复旧格式交叉编译配置，且托管标记与写入条件一致", async (t) => {
  const p = await sample()
  t.after(() => rm(p.root, { recursive: true, force: true }))
  const lists = parseCmakeText(
    "cmake_minimum_required(VERSION 3.20)\nproject(app LANGUAGES CXX)\nadd_executable(app main.cpp)\n",
  )
  await writeFile(join(p.root, "CMakeLists.txt"), renderCmake(lists))
  await writeFile(join(p.root, "main.cpp"), "int main(){return 0;}\n")
  await writeFile(
    join(p.root, "CMakePresets.json"),
    JSON.stringify({
      version: 2,
      configurePresets: [
        {
          name: "cpp-plus",
          generator: "Ninja",
          binaryDir: "${sourceDir}/build",
          cacheVariables: {
            CMAKE_SYSTEM_NAME: "Linux",
            CMAKE_SYSTEM_PROCESSOR: "arm",
            CMAKE_C_COMPILER: "arm-linux-gnueabihf-gcc",
            CMAKE_CXX_COMPILER: "arm-linux-gnueabihf-g++",
            CMAKE_CXX_STANDARD: "20",
            CMAKE_SYSROOT: "/opt/sysroot",
            VCPKG_TARGET_TRIPLET: "arm-linux",
          },
        },
      ],
    }),
  )
  const restored = await discover(p.root)
  assert.equal(restored.options.targetEnv, "cross")
  assert.equal(restored.options.targetTriple, "arm-linux-gnueabihf")
  assert.equal(restored.options.compiler, "GCC")
  assert.equal(restored.options.cpp, "20")
  assert.equal(restored.options.sysroot, "/opt/sysroot")
  assert.equal(restored.options.vcpkgTriplet, "arm-linux")
  const managed: Project = {
    ...restored,
    existing: true,
    managed: true,
  }
  assert.equal(
    compileConfigActive(managed, {
      ...restored.options,
      standardOverride: false,
    }),
    true,
  )
  assert.equal(
    compileConfigActive({ ...managed, managed: false, formatted: false }, {
      ...restored.options,
      standardOverride: false,
    }),
    false,
  )
})

test("ELF 架构映射与 vcpkg Architecture 校验", () => {
  assert.equal(elfMachineForTarget("arm-linux-gnueabihf")?.code, 40)
  assert.equal(elfMachineForTarget("aarch64-linux-gnu")?.code, 183)
  assert.equal(elfMachineForTarget("riscv64-linux-gnu")?.code, 243)
  assert.equal(elfMachineForTarget("x86_64-linux-gnu")?.code, 62)
  const status = [
    "Package: fmt\nArchitecture: x64\nStatus: install ok installed\n",
    "Package: zlib\nArchitecture: arm64\nStatus: install ok installed\n",
  ].join("\n")
  assert.deepEqual(missingVcpkgPorts(status, ["fmt", "zlib"], "arm64"), ["fmt"])
  assert.deepEqual(missingVcpkgPorts(status, ["fmt"], "x64"), [])
  assert.deepEqual(missingVcpkgPorts(status, ["fmt", "missing"], "x64"), [
    "missing",
  ])
  assert.deepEqual(missingVcpkgPorts(null, ["fmt"], "x64"), ["fmt"])
})
