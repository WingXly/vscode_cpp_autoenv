import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { management, scopeFor } from "../src/scope"
import { parseCmakeText, renderCmake } from "../src/cmake"
import { defaults, type Project } from "../src/model"
import { applyConfig } from "../src/engine"
import { scopedPlan } from "../src/generate"
import { bindDependency, editLinks } from "../src/linking"
import { discover } from "../src/inspect"
import { json, read } from "../src/io"

function project(): Project {
  const cmake = parseCmakeText(
    "project(sample CXX)\nadd_executable(app main.cpp)",
  )
  return {
    root: "",
    source: ["main.cpp"],
    entries: ["main.cpp"],
    existing: true,
    managed: true,
    formatted: true,
    options: { ...structuredClone(defaults), preset: true },
    make: false,
    cmake,
    versions: {},
    standards: {},
    folders: [],
    snap: false,
    env: "",
    targets: [],
  }
}
const stop = async (): Promise<never> => {
  throw Error("不应调用项目构建或配置")
}
const hooks = { configure: stop, build: stop }
test("仅识别不生成文件，首次托管和工具链变更完整验证，标准变更仅配置", async () => {
  const p = project(),
    o = p.options
  const view = { ...o, preset: false }
  assert.equal(management(p, view), "browse")
  assert.deepEqual((await scopedPlan(p, view, scopeFor(p, view))).changes, [])
  assert.equal(scopeFor({ ...p, managed: false }, o), "full")
  assert.equal(scopeFor(p, o, p.cmake), "none")
  assert.equal(scopeFor(p, { ...o, cpp: "23" }), "configure")
  assert.equal(scopeFor(p, { ...o, compiler: "Clang" }), "full")
  assert.equal(
    scopeFor(p, { ...o, assetMirror: "https://mirror.example/cache/" }),
    "settings",
  )
  const other = {
    ...p,
    managed: false,
    existing: false,
    options: { ...view, mode: "Direct" },
  }
  assert.equal(scopeFor(other, view), "none")
  assert.equal(scopeFor(other, o), "full")
})
test("纯新增依赖、混合变更、删除、原生库分别判断", () => {
  const p = project()
  const a = editLinks(p, p.options, p.cmake!, "app", [
    { value: "fmt", scope: "PRIVATE" },
  ])
  assert.equal(scopeFor(p, a.options, a.model), "dependencies")
  assert.equal(scopeFor(p, { ...a.options, cpp: "23" }, a.model), "configure")
  assert.equal(
    scopeFor({ ...p, options: a.options, cmake: a.model }, p.options, p.cmake),
    "configure",
  )
  a.model.targets[0].sources.push({ value: "x.cpp", scope: "PRIVATE" })
  assert.equal(scopeFor(p, a.options, a.model), "configure")
  const b = editLinks(p, p.options, p.cmake!, "app", [
    { value: "dl", scope: "PRIVATE" },
  ])
  assert.equal(scopeFor(p, b.options, b.model), "configure")
})
test("语言服务单独应用保留自定义配置、编译数据库和选定驱动", async (t) => {
  const p = project()
  p.root = await fs.mkdtemp(join(tmpdir(), "editor-"))
  t.after(() => fs.rm(p.root, { recursive: true, force: true }))
  await fs.mkdir(join(p.root, ".vscode"))
  const path = join(p.root, ".vscode/settings.json")
  const args = ["--compile-commands-dir=/external", "--query-driver=/tools/foo"]
  await fs.writeFile(
    path,
    JSON.stringify({ "clangd.arguments": args, "cmake.generator": "custom" }),
  )
  const o = { ...p.options, clangd: false }
  const scope = scopeFor(p, o, p.cmake)
  assert.equal(scope, "settings")
  const changes = await applyConfig(
    p,
    o,
    join(p.root, "snapshot"),
    () => {},
    { scope },
    hooks,
  )
  assert.deepEqual(
    changes.map((c) => c.file),
    [".vscode/settings.json"],
  )
  const settings = json(await read(path))
  assert.equal(settings["cmake.generator"], "custom")
  assert.deepEqual(settings["clangd.arguments"].slice(0, 2), args)
  assert.equal(settings["clangd.enable"], false)
})
test(
  "修改标准复用已有 CMake 缓存，不构建有错误的源码",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "scope-std-"))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    await fs.writeFile(join(root, "main.cpp"), "#error should not build")
    const snapshot = join(root, "snapshot")
    const start = await discover(root, { preset: true, cpp: "20" })
    await applyConfig(start, start.options, snapshot, () => {}, {
      scope: "full",
    })
    const initial = await discover(root, start.options)
    const p = await discover(root, start.options, [root], initial.cmakeRevision)
    assert.equal(p.managed, true)
    const o = { ...p.options, cpp: "17" }
    const scope = scopeFor(p, o, p.cmake)
    assert.equal(scope, "configure")
    await applyConfig(
      p,
      o,
      snapshot,
      () => {},
      { scope, cmake: p.cmake },
      { build: stop },
    )
    assert.match(
      (await read(join(root, o.directory, "CMakeCache.txt")))!,
      /^CMAKE_CXX_STANDARD:[^=]+=17$/m,
    )
  },
)
for (const kind of ["pkg-config", "vcpkg"])
  test(
    "独立检查新增依赖 " + kind + " 不编译项目，失败时保留原文件",
    {
      skip:
        process.platform !== "linux" ||
        (kind === "vcpkg" && !process.env.VCPKG_ROOT),
    },
    async (t) => {
      const root = await fs.mkdtemp(join(tmpdir(), "probe test-"))
      t.after(() => fs.rm(root, { recursive: true, force: true }))
      const path = join(root, "CMakeLists.txt")
      const text = renderCmake(project().cmake!)
      await fs.writeFile(path, text)
      await fs.writeFile(
        join(root, "main.cpp"),
        "#error project must not be built\n",
      )
      const system = kind === "pkg-config"
      const name = system ? "zlib" : "localmath"
      if (!system) {
        const port = join(root, "ports/localmath")
        await fs.mkdir(port, { recursive: true })
        await fs.writeFile(
          join(root, "vcpkg-configuration.json"),
          JSON.stringify({ "overlay-ports": ["./ports"] }),
        )
        await fs.writeFile(
          join(port, "vcpkg.json"),
          JSON.stringify({ name, version: "1.0.0" }),
        )
        await fs.writeFile(
          join(port, "portfile.cmake"),
          [
            'file(WRITE "${CURRENT_PACKAGES_DIR}/include/localmath.h" "/* test */")',
            'file(WRITE "${CURRENT_PACKAGES_DIR}/share/localmath/copyright" "fixture")',
            'file(WRITE "${CURRENT_PACKAGES_DIR}/share/localmath/localmathConfig.cmake" "add_library(localmath::localmath INTERFACE IMPORTED)")',
          ].join("\n"),
        )
      }
      const p = await discover(root, { preset: true, systemBinaries: true })
      p.managed = true
      const tryAdd = async (bad: boolean) => {
        const a = bindDependency(
          p,
          { model: p.cmake!, options: p.options },
          system,
          system && bad ? "cppplus_missing_12345" : name,
          bad
            ? "localmath localmath::missing"
            : "localmath localmath::localmath",
          [{ target: "app", scope: "PRIVATE" }],
        )
        const scope = scopeFor(p, a.options, a.model)
        assert.equal(scope, "dependencies")
        await applyConfig(
          p,
          a.options,
          join(root, "snapshot"),
          () => {},
          { scope, cmake: a.model },
          hooks,
        )
      }
      await assert.rejects(
        tryAdd(true),
        /cppplus_missing_12345|localmath::missing/,
      )
      assert.equal(await read(path), text)
      assert.equal(await read(join(root, "vcpkg.json")), null)
      await tryAdd(false)
      assert.ok((await read(path))!.includes(name))
      assert.equal(await read(join(root, "build/CMakeCache.txt")), null)
      if (!system)
        assert.deepEqual(
          json(await read(join(root, "vcpkg.json"))).dependencies,
          [name],
        )
    },
  )
