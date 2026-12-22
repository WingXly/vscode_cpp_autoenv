import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { parseCmakeText } from "../src/cmake"
import { defaults, type Project } from "../src/model"
import { libraryLists, type PackageCatalog } from "../src/catalog"
import { toolCommands } from "../src/navigation"

const fmt = { name: "fmt", owner: "libfmt-dev" }
const boost = { name: "boost-system", version: "1.92", triplet: "x64-linux" }
const catalog: PackageCatalog = {
  modules: [fmt, { name: "zlib" }],
  apt: [
    { name: "libfmt-dev", version: "9.1", arch: "amd64" },
    { name: "bash", version: "5", arch: "amd64" },
  ],
  global: [],
  unavailable: [],
}
const p: Project = {
  root: "/tmp/demo",
  source: [],
  entries: [],
  existing: true,
  make: false,
  versions: {},
  standards: {},
  folders: [],
  snap: false,
  env: "Linux",
  targets: [],
  options: { ...defaults, ports: ["boost-system"], system: ["fmt"] },
  dependencies: {
    exists: true,
    native: "x64-linux",
    platforms: ["x64-linux"],
    installed: [boost],
  },
}
const doc = parseCmakeText(
  [
    "project(example CXX)",
    "find_package(Boost REQUIRED COMPONENTS system)",
    "find_package(PkgConfig REQUIRED)",
    "pkg_check_modules(CPPPLUS_0 REQUIRED IMPORTED_TARGET fmt)",
    "add_executable(app main.cpp)",
    "target_link_libraries(app PRIVATE Boost::system PkgConfig::CPPPLUS_0)",
  ].join("\n"),
)

test("项目栏汇总清单和系统链接，已安装栏包含项目外的包", () => {
  const rows = libraryLists(p, p.options, doc, catalog)
  assert.deepEqual(
    rows.project.map((x) => x.name),
    ["boost-system", "fmt"],
  )
  assert.deepEqual(
    rows.project.map((x) => x.targets),
    [["app"], ["app"]],
  )
  assert.deepEqual(
    rows.installed.map((x) => x.name),
    ["boost-system", "fmt", "bash", "zlib"],
  )
  assert.equal(rows.project[1].sources[0].kind, "pkg-config")
  assert.match(rows.project[1].sources[0].detail, /APT · libfmt-dev · 9.1/)
  assert.equal(rows.installed[2].sources[0].kind, "APT")
})

test("合并同名多来源和不同架构，保留来源、版本及所有 APT 包", () => {
  const packages = Array.from({ length: 1200 }, (_, i) => ({
    name: "pkg" + i,
    version: "1",
    arch: "amd64",
  }))
  const installedByTarget = {
    "x64-linux": [boost],
    "arm64-linux": [{ ...boost, triplet: "arm64-linux" }],
  }
  const rows = libraryLists(
    { ...p, dependencies: { ...p.dependencies!, installedByTarget } },
    p.options,
    doc,
    {
      ...catalog,
      apt: [...catalog.apt, ...packages],
      global: [
        { ...boost, name: "fmt" },
        { ...boost, name: "curl" },
      ],
    },
  )
  assert.equal(rows.installed.length, 1205)
  const boostRows = rows.installed[0].sources
  assert.equal(boostRows.length, 2)
  assert.match(boostRows[1].detail, /arm64-linux/)
  assert.deepEqual(
    rows.installed[1].sources.map((x) => x.kind),
    ["pkg-config", "vcpkg"],
  )
  assert.deepEqual(
    rows.project[1].sources.map((x) => x.kind),
    ["pkg-config"],
  )
  assert.ok(rows.installed.some((row) => row.name === "pkg1199"))
})

test("手写 CMake 识别外部依赖，不将内部目标和构建参数列为包", () => {
  const cmake = parseCmakeText(
    "project(app)\nfind_package(Threads REQUIRED)\nadd_library(core a.cpp)\nadd_executable(client b.cpp)\ntarget_link_libraries(client PRIVATE core Threads::Threads -pthread m dl pthread rt atomic)",
  )
  const rows = libraryLists(p, defaults, cmake, catalog)
  assert.deepEqual(
    rows.project.map((x) => x.name),
    ["Threads"],
  )
  assert.deepEqual(rows.project[0].targets, ["client"])
  assert.equal(rows.project[0].sources[0].kind, "CMake")
})
test("清单待安装项和未检测到的模块不会被计入已安装", () => {
  const rows = libraryLists(p, { ...p.options, ports: ["spdlog"] }, null, {
    ...catalog,
    modules: [],
  })
  assert.deepEqual(
    rows.project.map((x) => x.name),
    ["fmt", "spdlog"],
  )
  assert.equal(
    rows.installed.some((x) => x.name === "fmt" || x.name === "spdlog"),
    false,
  )
})
test("检查工具链命令注册在主边栏", async () => {
  const { contributes } = JSON.parse(await readFile("package.json", "utf8"))
  assert.ok(
    contributes.commands.some(
      (c: any) => c.command === "cppPlus.tools" && c.title === "检查工具链",
    ),
  )
  assert.ok(
    contributes.views.cppPlus.some((v: any) => v.id === "cppPlus.start"),
  )
  assert.ok(
    toolCommands.some((t) => t.id === "tools" && t.label === "检查工具链"),
  )
  for (const { id, label } of toolCommands)
    assert.ok(
      contributes.commands.some(
        (c: any) => c.command === "cppPlus." + id && c.title === label,
      ),
    )
})
